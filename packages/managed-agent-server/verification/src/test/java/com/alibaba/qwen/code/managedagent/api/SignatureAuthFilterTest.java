package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.config.BrokerSecurity;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.http.HttpServletRequest;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.boot.autoconfigure.web.ServerProperties;
import org.springframework.boot.autoconfigure.web.servlet.WebMvcProperties;
import org.springframework.core.Ordered;
import org.springframework.mock.web.MockFilterChain;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

import java.net.InetAddress;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.Duration;
import java.util.HexFormat;

import static org.assertj.core.api.Assertions.assertThat;

// 【補足】このファイルの役割: api/SignatureAuthFilter（公開 API の HMAC 署名認証フィルター）のテスト。
// auth.mode=signed のとき、公開 API（/v1/agents/...、/api/agent/web-shell/...）へのリクエストに対し、
// 署名ヘッダー（アクター ID・タイムスタンプ・署名）を検証し、成功すればテナント/アクターを表す
// AuthenticatedTenantActor を Principal（認証済み主体）としてリクエストに設定して次のフィルターへ渡す。
// 署名の対象（正規化文字列）は下の sign() のとおり、
//   "qwen-broker-auth-v1" / メソッド / 生の URI / クエリ / テナント / アクター / タイムスタンプ / 本文の SHA-256 / 冪等キー
// を改行でつないだもので、共有鍵 KEY による HMAC-SHA256 の 16 進表記に "v1=" を付けたものが署名になる。
// 検証観点: 改ざん（本文・クエリ・アクター）の検出、時刻ずれ（drift）の許容範囲、必須ヘッダー、本文サイズ上限、
// URL 表記ゆれ、内部 API や open モードでは何もしないこと、ターミナル WebSocket アップグレードの例外扱い。
public class SignatureAuthFilterTest {
    // 【補足】テスト用の HMAC 共有鍵（32 文字）。本番では設定 auth.signing-key で与える。
    private static final String KEY =
            "0123456789abcdef0123456789abcdef";
    private static final ObjectMapper JSON = new ObjectMapper();

    // 【補足】拡張機能アーカイブのアップロード（application/octet-stream のバイナリ本文）では、本文が JSON 用の上限
    // （ここでは 1 バイト）を超えてもディスクに一時保存（spool）して署名検証でき、さらにクエリのメタデータも署名対象に
    // 含まれることを検証する。@ParameterizedTest + @ValueSource で 5 種類のパスに対して同じテストを繰り返す。
    // ループで tamper=false（そのまま → 200 で通過）と tamper=true（クエリ改ざん → 401）の両方を確認する。
    @ParameterizedTest
    @ValueSource(strings = {"/v1/agents/workspaces/workspace/extensions",
        "/v1/agents/workspaces/workspace/extensions/imports",
        "/v1/agents/workspaces/workspace/extensions/imports/preview",
        "/api/agent/web-shell/v1/workspace-extensions/imports",
        "/api/agent/web-shell/v1/workspace-extensions/imports/preview"})
    public void authenticatesExtensionArchivesFromADiskSpoolAndSignsTheirMetadataQuery(String path)
            throws Exception {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getAuth().setMode("signed");
        properties.getAuth().setSigningKey(KEY);
        properties.getAuth().setMaxSignedBodyBytes(1);
        ServerProperties server = new ServerProperties();
        server.setAddress(InetAddress.getByName("127.0.0.1"));
        SignatureAuthFilter filter = filter(new BrokerSecurity(properties, server, new WebMvcProperties()));
        byte[] archive = "a binary archive larger than the JSON body limit".getBytes(StandardCharsets.UTF_8);
        String metadata = "{\"sourceKind\":\"skill\",\"sourceDigest\":\"" + sha256Hex(archive)
                + "\",\"compilerVersion\":1,\"target\":{\"platform\":\"linux\",\"arch\":\"any\"}}";
        String query = path.endsWith("/extensions")
                ? "packageDigest=" + sha256Hex(archive) + "&manifest=eyJzY2hlbWFWZXJzaW9uIjoxfQ"
                : "metadata=" + java.util.Base64.getUrlEncoder().withoutPadding()
                        .encodeToString(metadata.getBytes(StandardCharsets.UTF_8));
        String timestamp = now();
        String signature = sign("POST", path, query, "tenant-a", "actor-a", timestamp, archive, "publish");
        for (boolean tamper : new boolean[] {false, true}) {
            MockHttpServletRequest request = request("POST", path);
            request.setContentType("application/octet-stream");
            request.setContent(archive);
            request.setQueryString(tamper ? query + "changed" : query);
            request.addHeader(SignatureAuthFilter.ACTOR_HEADER, "actor-a");
            request.addHeader(SignatureAuthFilter.TIMESTAMP_HEADER, timestamp);
            request.addHeader(SignatureAuthFilter.SIGNATURE_HEADER, signature);
            request.addHeader("Idempotency-Key", "publish");
            MockHttpServletResponse response = new MockHttpServletResponse();
            java.util.concurrent.atomic.AtomicBoolean accepted = new java.util.concurrent.atomic.AtomicBoolean();
            filter.doFilter(request, response, (wrapped, result) -> {
                assertThat(wrapped.getInputStream().readAllBytes()).isEqualTo(archive);
                assertThat(((HttpServletRequest) wrapped).getUserPrincipal()).isInstanceOf(AuthenticatedTenantActor.class);
                accepted.set(true);
            });
            assertThat(accepted.get()).isEqualTo(!tamper);
            assertThat(response.getStatus()).isEqualTo(tamper ? 401 : 200);
        }
    }

    // 【補足】open モード（署名なし）ではフィルターは何もせず Principal を設定しないこと、
    // フィルターの実行順が HIGHEST_PRECEDENCE + 10（ヘッダーで主体を代用する TrustedActorHeaderFilter より前）であることを検証する。
    @Test
    public void staysOutOfOpenModeAndRunsBeforeTheHeaderStandIn() throws Exception {
        SignatureAuthFilter filter = filter(open());
        MockHttpServletRequest request = request("GET",
                "/v1/agents/sessions");
        MockHttpServletResponse response = new MockHttpServletResponse();
        MockFilterChain chain = new MockFilterChain();
        filter.doFilter(request, response, chain);
        assertThat(((HttpServletRequest) chain.getRequest())
                .getUserPrincipal()).isNull();
        assertThat(filter.getOrder())
                .isEqualTo(Ordered.HIGHEST_PRECEDENCE + 10);
    }

    // 【補足】正しい署名なら、後続（chain）が受け取るリクエストに tenant-a / actor-a の Principal が設定されることを検証する。
    @Test
    public void acceptsAValidSignatureAndInstallsThePrincipal() throws Exception {
        SignatureAuthFilter filter = filter(signed());
        String timestamp = now();
        MockHttpServletRequest request = request("POST",
                "/v1/agents/sessions");
        request.addHeader(SignatureAuthFilter.ACTOR_HEADER, "actor-a");
        request.addHeader(SignatureAuthFilter.TIMESTAMP_HEADER, timestamp);
        request.addHeader(SignatureAuthFilter.SIGNATURE_HEADER,
                sign("POST", "/v1/agents/sessions", "tenant-a", "actor-a",
                        timestamp));
        MockHttpServletResponse response = new MockHttpServletResponse();
        MockFilterChain chain = new MockFilterChain();
        filter.doFilter(request, response, chain);
        assertThat(((HttpServletRequest) chain.getRequest())
                .getUserPrincipal()).isInstanceOfSatisfying(
                        AuthenticatedTenantActor.class, actor -> {
                            assertThat(actor.tenantId()).isEqualTo("tenant-a");
                            assertThat(actor.actorId()).isEqualTo("actor-a");
                        });
    }

    // 【補足】3 パターンの拒否を検証する:
    //   1. 署名ヘッダーなし → 401 authentication_required
    //   2. 別アクター（attacker）で計算した署名を actor-a として送る（なりすまし）→ 401 invalid_signature
    //   3. 1 時間前のタイムスタンプ（再送攻撃 replay の想定）→ 401 invalid_signature
    @Test
    public void rejectsMissingAndWrongSignatures() throws Exception {
        SignatureAuthFilter filter = filter(signed());
        String timestamp = now();

        MockHttpServletResponse missing = new MockHttpServletResponse();
        MockHttpServletRequest unsigned = request("GET",
                "/v1/agents/sessions");
        filter.doFilter(unsigned, missing, new MockFilterChain());
        assertThat(missing.getStatus()).isEqualTo(401);
        assertThat(missing.getContentAsString())
                .contains("authentication_required");

        MockHttpServletResponse wrong = new MockHttpServletResponse();
        MockHttpServletRequest forged = request("GET",
                "/v1/agents/sessions");
        forged.addHeader(SignatureAuthFilter.ACTOR_HEADER, "actor-a");
        forged.addHeader(SignatureAuthFilter.TIMESTAMP_HEADER, timestamp);
        forged.addHeader(SignatureAuthFilter.SIGNATURE_HEADER,
                sign("GET", "/v1/agents/sessions", "tenant-a", "attacker",
                        timestamp));
        filter.doFilter(forged, wrong, new MockFilterChain());
        assertThat(wrong.getStatus()).isEqualTo(401);
        assertThat(wrong.getContentAsString()).contains("invalid_signature");

        MockHttpServletResponse stale = new MockHttpServletResponse();
        MockHttpServletRequest old = request("GET", "/v1/agents/sessions");
        String oldTimestamp = Long.toString(
                System.currentTimeMillis() / 1000L - 3600);
        old.addHeader(SignatureAuthFilter.ACTOR_HEADER, "actor-a");
        old.addHeader(SignatureAuthFilter.TIMESTAMP_HEADER, oldTimestamp);
        old.addHeader(SignatureAuthFilter.SIGNATURE_HEADER,
                sign("GET", "/v1/agents/sessions", "tenant-a", "actor-a",
                        oldTimestamp));
        filter.doFilter(old, stale, new MockFilterChain());
        assertThat(stale.getStatus()).isEqualTo(401);
        assertThat(stale.getContentAsString()).contains("invalid_signature");
    }

    // 【補足】ローカルディレクトリ取り込み機能を有効にしても、その API は署名認証の対象のままであることを検証する。
    // 正しい署名 → 通過、署名なし → 401、アクターだけ差し替え → 401。ローカルのファイルパスを扱う危険な操作のため。
    @Test
    public void localDirectoryImportStillRequiresSignedTenantAndActor() throws Exception {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getAuth().setMode("signed");
        properties.getAuth().setSigningKey(KEY);
        properties.getRuntimeBroker().setLocalDirectoryImportEnabled(true);
        ServerProperties server = new ServerProperties();
        server.setAddress(InetAddress.getByName("127.0.0.1"));
        SignatureAuthFilter filter = filter(new BrokerSecurity(properties, server, new WebMvcProperties()));
        byte[] body = "{\"localPath\":\"/projects/example\"}".getBytes(StandardCharsets.UTF_8);
        for (String path : new String[] {"/api/agent/web-shell/v1/workspaces/directories/query",
                "/api/agent/web-shell/v1/workspaces/create"}) {
            String timestamp = now();
            String signature = sign("POST", path, "tenant-a", "actor-a", timestamp, body, null);
            MockHttpServletRequest valid = request("POST", path);
            valid.setContent(body);
            valid.addHeader(SignatureAuthFilter.ACTOR_HEADER, "actor-a");
            valid.addHeader(SignatureAuthFilter.TIMESTAMP_HEADER, timestamp);
            valid.addHeader(SignatureAuthFilter.SIGNATURE_HEADER, signature);
            MockFilterChain accepted = new MockFilterChain();
            filter.doFilter(valid, new MockHttpServletResponse(), accepted);
            assertThat(((HttpServletRequest) accepted.getRequest()).getUserPrincipal())
                    .isInstanceOfSatisfying(AuthenticatedTenantActor.class, actor -> {
                        assertThat(actor.tenantId()).isEqualTo("tenant-a");
                        assertThat(actor.actorId()).isEqualTo("actor-a");
                    });

            MockHttpServletRequest unsigned = request("POST", path);
            unsigned.setContent(body);
            unsigned.addHeader(SignatureAuthFilter.ACTOR_HEADER, "actor-a");
            MockHttpServletResponse missing = new MockHttpServletResponse();
            filter.doFilter(unsigned, missing, new MockFilterChain());
            assertThat(missing.getStatus()).isEqualTo(401);

            MockHttpServletRequest forged = request("POST", path);
            forged.setContent(body);
            forged.addHeader(SignatureAuthFilter.ACTOR_HEADER, "other-actor");
            forged.addHeader(SignatureAuthFilter.TIMESTAMP_HEADER, timestamp);
            forged.addHeader(SignatureAuthFilter.SIGNATURE_HEADER, signature);
            MockHttpServletResponse denied = new MockHttpServletResponse();
            filter.doFilter(forged, denied, new MockFilterChain());
            assertThat(denied.getStatus()).isEqualTo(401);
            assertThat(denied.getContentAsString()).contains("invalid_signature");
        }
    }

    // 【補足】内部 API（/internal/...）は別の仕組みで保護されるためこのフィルターの対象外であること、
    // テナントヘッダーが無いリクエストはこのフィルターでは判断せず、そのまま後続に渡す（Principal なし）ことを検証する。
    @Test
    public void doesNotCoverTheInternalSurfaceAndIgnoresAMissingTenant() throws Exception {
        SignatureAuthFilter filter = filter(signed());
        MockHttpServletRequest internal = new MockHttpServletRequest("POST",
                "/internal/managed-session-store/v1/sessions/s/writers:acquire");
        MockFilterChain chain = new MockFilterChain();
        filter.doFilter(internal, new MockHttpServletResponse(), chain);
        assertThat(((HttpServletRequest) chain.getRequest())
                .getUserPrincipal()).isNull();

        MockHttpServletRequest noTenant = new MockHttpServletRequest("GET",
                "/v1/agents/sessions");
        MockFilterChain second = new MockFilterChain();
        filter.doFilter(noTenant, new MockHttpServletResponse(), second);
        assertThat(((HttpServletRequest) second.getRequest())
                .getUserPrincipal()).isNull();
    }

    // 【補足】数値でないタイムスタンプは例外にならず 401 invalid_signature で拒否されることを検証する。
    @Test
    public void rejectsAnUnparsableTimestamp() throws Exception {
        SignatureAuthFilter filter = filter(signed());
        MockHttpServletRequest request = request("GET",
                "/v1/agents/sessions");
        request.addHeader(SignatureAuthFilter.ACTOR_HEADER, "actor-a");
        request.addHeader(SignatureAuthFilter.TIMESTAMP_HEADER, "not-a-number");
        request.addHeader(SignatureAuthFilter.SIGNATURE_HEADER, "v1=" + "0".repeat(64));
        MockHttpServletResponse response = new MockHttpServletResponse();
        filter.doFilter(request, response, new MockFilterChain());
        assertThat(response.getStatus()).isEqualTo(401);
        assertThat(response.getContentAsString())
                .contains("invalid_signature");
    }

    // 【補足】本文と冪等キー（Idempotency-Key）も署名対象であることを検証する。同じ署名のまま本文を差し替えると 401。
    @Test
    public void coversBodyQueryAndIdempotencyKey() throws Exception {
        SignatureAuthFilter filter = filter(signed());
        byte[] body = "{\"agent_id\":\"qwen-code\"}"
                .getBytes(StandardCharsets.UTF_8);
        String timestamp = now();
        String signed = sign("POST", "/v1/agents/sessions", "tenant-a",
                "actor-a", timestamp, body, "key-1");

        MockHttpServletRequest good = request("POST", "/v1/agents/sessions");
        good.addHeader(SignatureAuthFilter.ACTOR_HEADER, "actor-a");
        good.addHeader(SignatureAuthFilter.TIMESTAMP_HEADER, timestamp);
        good.addHeader(SignatureAuthFilter.SIGNATURE_HEADER, signed);
        good.addHeader(SignatureAuthFilter.IDEMPOTENCY_HEADER, "key-1");
        good.setContent(body);
        MockHttpServletResponse accepted = new MockHttpServletResponse();
        MockFilterChain chain = new MockFilterChain();
        filter.doFilter(good, accepted, chain);
        assertThat(((HttpServletRequest) chain.getRequest())
                .getUserPrincipal()).isNotNull();

        // The same signature over a substituted body is a different request.
        // 本体を差し替えれば、署名が同じでも別のリクエストである。
        MockHttpServletRequest swapped = request("POST",
                "/v1/agents/sessions");
        swapped.addHeader(SignatureAuthFilter.ACTOR_HEADER, "actor-a");
        swapped.addHeader(SignatureAuthFilter.TIMESTAMP_HEADER, timestamp);
        swapped.addHeader(SignatureAuthFilter.SIGNATURE_HEADER, signed);
        swapped.addHeader(SignatureAuthFilter.IDEMPOTENCY_HEADER, "key-1");
        swapped.setContent("{\"agent_id\":\"other\"}"
                .getBytes(StandardCharsets.UTF_8));
        MockHttpServletResponse denied = new MockHttpServletResponse();
        filter.doFilter(swapped, denied, new MockFilterChain());
        assertThat(denied.getStatus()).isEqualTo(401);
    }

    // 【補足】許容する時刻ずれ（allowedDrift）を 1 秒に設定すると、2 秒前のタイムスタンプが拒否されることを検証する（設定値が効くこと）。
    @Test
    public void honorsTheConfiguredDriftWindow() throws Exception {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getAuth().setMode("signed");
        properties.getAuth().setSigningKey(KEY);
        properties.getAuth().setAllowedDrift(Duration.ofSeconds(1));
        ServerProperties server = new ServerProperties();
        server.setAddress(InetAddress.getByName("127.0.0.1"));
        SignatureAuthFilter filter = filter(
                new BrokerSecurity(properties, server, new WebMvcProperties()));

        // Two seconds old: inside the default 5m, outside the 1s window.
        // 2 秒前のリクエストは既定の 5 分には収まるが、1 秒の許容範囲からは外れる。
        String timestamp = Long.toString(
                System.currentTimeMillis() / 1000L - 2);
        MockHttpServletRequest request = request("GET",
                "/v1/agents/sessions");
        request.addHeader(SignatureAuthFilter.ACTOR_HEADER, "actor-a");
        request.addHeader(SignatureAuthFilter.TIMESTAMP_HEADER, timestamp);
        request.addHeader(SignatureAuthFilter.SIGNATURE_HEADER,
                sign("GET", "/v1/agents/sessions", "tenant-a", "actor-a",
                        timestamp));
        MockHttpServletResponse response = new MockHttpServletResponse();
        filter.doFilter(request, response, new MockFilterChain());
        assertThat(response.getStatus()).isEqualTo(401);
        assertThat(response.getContentAsString()).contains("drift");
    }

    // 【補足】Web Shell 用 API（/api/agent/web-shell/...）も署名必須であることを検証する。署名なし → 401、正しい署名 → 通過。
    @Test
    public void coversTheWebShellSurface() throws Exception {
        SignatureAuthFilter filter = filter(signed());
        MockHttpServletResponse unsigned = new MockHttpServletResponse();
        filter.doFilter(request("POST",
                "/api/agent/web-shell/v1/sessions/query"), unsigned,
                new MockFilterChain());
        assertThat(unsigned.getStatus()).isEqualTo(401);

        String timestamp = now();
        MockHttpServletRequest signedRequest = request("POST",
                "/api/agent/web-shell/v1/sessions/query");
        signedRequest.addHeader(SignatureAuthFilter.ACTOR_HEADER, "actor-a");
        signedRequest.addHeader(SignatureAuthFilter.TIMESTAMP_HEADER,
                timestamp);
        signedRequest.addHeader(SignatureAuthFilter.SIGNATURE_HEADER,
                sign("POST", "/api/agent/web-shell/v1/sessions/query",
                        "tenant-a", "actor-a", timestamp));
        MockHttpServletResponse accepted = new MockHttpServletResponse();
        MockFilterChain chain = new MockFilterChain();
        filter.doFilter(signedRequest, accepted, chain);
        assertThat(((HttpServletRequest) chain.getRequest())
                .getUserPrincipal()).isNotNull();
    }

    // 【補足】"/v1/agents" そのもの、"%61"（= "a"）のエンコード表記、";jsessionid=..." 付きの表記でも
    // 署名なしは拒否されることを検証する。表記ゆれで認証を回避されないようにするため。
    @Test
    public void coversTheBareCollectionRouteAndNormalizedSpellings() throws Exception {
        SignatureAuthFilter filter = filter(signed());
        for (String path : new String[] {"/v1/agents", "/v1/%61gents",
                "/v1/agents;jsessionid=abc"}) {
            MockHttpServletResponse response = new MockHttpServletResponse();
            filter.doFilter(request("POST", path), response,
                    new MockFilterChain());
            assertThat(response.getStatus()).as(path).isEqualTo(401);
            assertThat(response.getContentAsString()).as(path)
                    .contains("authentication_required");
        }

        String timestamp = now();
        MockHttpServletRequest signedRequest = request("POST", "/v1/agents");
        signedRequest.addHeader(SignatureAuthFilter.ACTOR_HEADER, "actor-a");
        signedRequest.addHeader(SignatureAuthFilter.TIMESTAMP_HEADER,
                timestamp);
        signedRequest.addHeader(SignatureAuthFilter.SIGNATURE_HEADER,
                sign("POST", "/v1/agents", "tenant-a", "actor-a", timestamp));
        MockHttpServletResponse accepted = new MockHttpServletResponse();
        MockFilterChain chain = new MockFilterChain();
        filter.doFilter(signedRequest, accepted, chain);
        assertThat(((HttpServletRequest) chain.getRequest())
                .getUserPrincipal()).isNotNull();
    }

    // 【補足】アクター・署名・タイムスタンプの 3 ヘッダーのうち 1 つでも欠ければ 401 になることを、1 つずつ省いて検証する。
    @Test
    public void requiresEachSignatureHeader() throws Exception {
        SignatureAuthFilter filter = filter(signed());
        String timestamp = now();
        String signature = sign("GET", "/v1/agents/sessions", "tenant-a",
                "actor-a", timestamp);
        for (String omitted : new String[] {SignatureAuthFilter.ACTOR_HEADER,
                SignatureAuthFilter.SIGNATURE_HEADER,
                SignatureAuthFilter.TIMESTAMP_HEADER}) {
            MockHttpServletRequest request = request("GET",
                    "/v1/agents/sessions");
            if (!omitted.equals(SignatureAuthFilter.ACTOR_HEADER)) {
                request.addHeader(SignatureAuthFilter.ACTOR_HEADER, "actor-a");
            }
            if (!omitted.equals(SignatureAuthFilter.SIGNATURE_HEADER)) {
                request.addHeader(SignatureAuthFilter.SIGNATURE_HEADER,
                        signature);
            }
            if (!omitted.equals(SignatureAuthFilter.TIMESTAMP_HEADER)) {
                request.addHeader(SignatureAuthFilter.TIMESTAMP_HEADER,
                        timestamp);
            }
            MockHttpServletResponse response = new MockHttpServletResponse();
            filter.doFilter(request, response, new MockFilterChain());
            assertThat(response.getStatus()).as(omitted).isEqualTo(401);
            assertThat(response.getContentAsString()).as(omitted)
                    .contains("authentication_required");
        }
    }

    // 【補足】Idempotency-Key ヘッダーが複数あると、どちらを署名対象にするか曖昧になるため 400 invalid_request で拒否することを検証する。
    @Test
    public void rejectsARepeatedIdempotencyKey() throws Exception {
        SignatureAuthFilter filter = filter(signed());
        String timestamp = now();
        MockHttpServletRequest request = request("POST",
                "/v1/agents/sessions");
        request.addHeader(SignatureAuthFilter.ACTOR_HEADER, "actor-a");
        request.addHeader(SignatureAuthFilter.TIMESTAMP_HEADER, timestamp);
        request.addHeader(SignatureAuthFilter.SIGNATURE_HEADER,
                sign("POST", "/v1/agents/sessions", "tenant-a", "actor-a",
                        timestamp, new byte[0], "key-1"));
        request.addHeader(SignatureAuthFilter.IDEMPOTENCY_HEADER, "key-1");
        request.addHeader(SignatureAuthFilter.IDEMPOTENCY_HEADER, "key-2");
        MockHttpServletResponse response = new MockHttpServletResponse();
        filter.doFilter(request, response, new MockFilterChain());
        assertThat(response.getStatus()).isEqualTo(400);
        assertThat(response.getContentAsString()).contains("invalid_request");
    }

    // 【補足】署名検証のために本文をメモリにバッファする際の上限（maxSignedBodyBytes=1024）を検証する。
    // 2048 バイト → 413 payload_too_large、512 バイト → 署名検証まで進み通過。
    @Test
    public void boundsTheBufferedBody() throws Exception {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getAuth().setMode("signed");
        properties.getAuth().setSigningKey(KEY);
        properties.getAuth().setMaxSignedBodyBytes(1024);
        ServerProperties server = new ServerProperties();
        server.setAddress(InetAddress.getByName("127.0.0.1"));
        SignatureAuthFilter filter = filter(new BrokerSecurity(properties,
                server, new WebMvcProperties()));

        MockHttpServletRequest oversized = request("POST",
                "/v1/agents/sessions");
        oversized.addHeader(SignatureAuthFilter.ACTOR_HEADER, "actor-a");
        oversized.addHeader(SignatureAuthFilter.TIMESTAMP_HEADER, now());
        oversized.addHeader(SignatureAuthFilter.SIGNATURE_HEADER,
                "v1=" + "0".repeat(64));
        oversized.setContent(new byte[2048]);
        MockHttpServletResponse refused = new MockHttpServletResponse();
        filter.doFilter(oversized, refused, new MockFilterChain());
        assertThat(refused.getStatus()).isEqualTo(413);
        assertThat(refused.getContentAsString())
                .contains("payload_too_large");

        // Under the limit the request reaches the signature check.
        // 上限内ならリクエストは署名の確認まで進む。
        String timestamp = now();
        byte[] body = new byte[512];
        MockHttpServletRequest within = request("POST", "/v1/agents/sessions");
        within.addHeader(SignatureAuthFilter.ACTOR_HEADER, "actor-a");
        within.addHeader(SignatureAuthFilter.TIMESTAMP_HEADER, timestamp);
        within.addHeader(SignatureAuthFilter.SIGNATURE_HEADER,
                sign("POST", "/v1/agents/sessions", "tenant-a", "actor-a",
                        timestamp, body, null));
        within.setContent(body);
        MockHttpServletResponse accepted = new MockHttpServletResponse();
        MockFilterChain chain = new MockFilterChain();
        filter.doFilter(within, accepted, chain);
        assertThat(((HttpServletRequest) chain.getRequest())
                .getUserPrincipal()).isNotNull();
    }

    // 【補足】署名対象はデコード前の生の URI であることを検証する。クライアントとサーバーで URI の解釈がずれないよう、
    // 送信したそのままの文字列で署名を計算する取り決めになっている。
    @Test
    public void signsTheRawUriOnANormalizedSpelling() throws Exception {
        SignatureAuthFilter filter = filter(signed());
        String timestamp = now();
        // Signed over the raw (undecoded) URI: accepted.
        // デコード前の生の URI に対する署名は受け入れる。
        MockHttpServletRequest raw = request("POST", "/v1/%61gents");
        raw.addHeader(SignatureAuthFilter.ACTOR_HEADER, "actor-a");
        raw.addHeader(SignatureAuthFilter.TIMESTAMP_HEADER, timestamp);
        raw.addHeader(SignatureAuthFilter.SIGNATURE_HEADER,
                sign("POST", "/v1/%61gents", "tenant-a", "actor-a",
                        timestamp));
        MockHttpServletResponse accepted = new MockHttpServletResponse();
        MockFilterChain chain = new MockFilterChain();
        filter.doFilter(raw, accepted, chain);
        assertThat(((HttpServletRequest) chain.getRequest())
                .getUserPrincipal()).isNotNull();

        // Signed over the decoded path instead: refused.
        // デコード後のパスに対する署名は拒否する。
        MockHttpServletRequest decoded = request("POST", "/v1/%61gents");
        decoded.addHeader(SignatureAuthFilter.ACTOR_HEADER, "actor-a");
        decoded.addHeader(SignatureAuthFilter.TIMESTAMP_HEADER, timestamp);
        decoded.addHeader(SignatureAuthFilter.SIGNATURE_HEADER,
                sign("POST", "/v1/agents", "tenant-a", "actor-a", timestamp));
        MockHttpServletResponse refused = new MockHttpServletResponse();
        filter.doFilter(decoded, refused, new MockFilterChain());
        assertThat(refused.getStatus()).isEqualTo(401);
        assertThat(refused.getContentAsString()).contains("invalid_signature");
    }

    // 【補足】Content-Length がない（chunked）本文でも、読み取りの上限で 413 にできることを検証する。
    @Test
    public void boundsAChunkedBodyWhoseLengthIsUndeclared() throws Exception {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getAuth().setMode("signed");
        properties.getAuth().setSigningKey(KEY);
        properties.getAuth().setMaxSignedBodyBytes(1024);
        ServerProperties server = new ServerProperties();
        server.setAddress(InetAddress.getByName("127.0.0.1"));
        SignatureAuthFilter filter = filter(new BrokerSecurity(properties,
                server, new WebMvcProperties()));

        // A chunked request reports no declared length, so only the bounded
        // read can stop it.
        // チャンク転送のリクエストには長さの申告がないため、読み取り自体の上限で制限する必要がある。
        MockHttpServletRequest chunked = new MockHttpServletRequest("POST",
                "/v1/agents/sessions") {
            @Override
            public long getContentLengthLong() {
                return -1;
            }
        };
        chunked.addHeader(TenantContextFilter.HEADER, "tenant-a");
        chunked.setContent(new byte[2048]);
        chunked.addHeader(SignatureAuthFilter.ACTOR_HEADER, "actor-a");
        chunked.addHeader(SignatureAuthFilter.TIMESTAMP_HEADER, now());
        chunked.addHeader(SignatureAuthFilter.SIGNATURE_HEADER,
                "v1=" + "0".repeat(64));
        MockHttpServletResponse refused = new MockHttpServletResponse();
        filter.doFilter(chunked, refused, new MockFilterChain());
        assertThat(refused.getStatus()).isEqualTo(413);
        assertThat(refused.getContentAsString())
                .contains("payload_too_large");
    }

    // 【補足】クエリ文字列も署名対象であり、"limit=2" の署名を "limit=100" に流用できないことを検証する。
    @Test
    public void signsTheQueryString() throws Exception {
        SignatureAuthFilter filter = filter(signed());
        String timestamp = now();
        String signature = sign("GET", "/v1/agents/sessions", "limit=2",
                "tenant-a", "actor-a", timestamp, new byte[0], null);

        MockHttpServletRequest matching = request("GET",
                "/v1/agents/sessions");
        matching.setQueryString("limit=2");
        matching.addHeader(SignatureAuthFilter.ACTOR_HEADER, "actor-a");
        matching.addHeader(SignatureAuthFilter.TIMESTAMP_HEADER, timestamp);
        matching.addHeader(SignatureAuthFilter.SIGNATURE_HEADER, signature);
        MockHttpServletResponse accepted = new MockHttpServletResponse();
        MockFilterChain chain = new MockFilterChain();
        filter.doFilter(matching, accepted, chain);
        assertThat(((HttpServletRequest) chain.getRequest())
                .getUserPrincipal()).isNotNull();

        // The same signature replayed against another query is refused.
        // 同じ署名でも、別のクエリへの再利用は拒否する。
        MockHttpServletRequest replayed = request("GET",
                "/v1/agents/sessions");
        replayed.setQueryString("limit=100");
        replayed.addHeader(SignatureAuthFilter.ACTOR_HEADER, "actor-a");
        replayed.addHeader(SignatureAuthFilter.TIMESTAMP_HEADER, timestamp);
        replayed.addHeader(SignatureAuthFilter.SIGNATURE_HEADER, signature);
        MockHttpServletResponse denied = new MockHttpServletResponse();
        filter.doFilter(replayed, denied, new MockFilterChain());
        assertThat(denied.getStatus()).isEqualTo(401);
        assertThat(denied.getContentAsString()).contains("invalid_signature");
    }

    // 【補足】テナントヘッダー（TenantContextFilter.HEADER）に tenant-a を付けたリクエストを作る補助メソッド。
    // 署名にはテナントも含まれるため、各テストの sign(..., "tenant-a", ...) と一致させている。
    private static MockHttpServletRequest request(String method,
            String path) {
        MockHttpServletRequest request = new MockHttpServletRequest(method,
                path);
        request.addHeader(TenantContextFilter.HEADER, "tenant-a");
        return request;
    }

    // 【補足】ターミナル用 WebSocket のアップグレード要求（GET）は署名を免除し、使い切りチケットで別途認証することを検証する。
    // ただし同じパスへの POST や、チケットを発行する API には引き続き署名を要求する（免除範囲が広がらないこと）。
    @Test
    public void exemptsTheTerminalUpgradeInSignedMode() throws Exception {
        SignatureAuthFilter filter = filter(signed());
        // The upgrade authenticates with the single-use ticket, not the
        // signature headers a browser WebSocket cannot set.
        // アップグレードの認証には使い切りのチケットを使う。ブラウザーの WebSocket は署名ヘッダーを設定
        // できない。
        MockHttpServletRequest upgrade = request("GET",
                "/api/agent/web-shell/v1/sessions/s1/terminal");
        MockFilterChain passed = new MockFilterChain();
        MockHttpServletResponse response = new MockHttpServletResponse();
        filter.doFilter(upgrade, response, passed);
        assertThat(passed.getRequest()).isSameAs(upgrade);
        assertThat(response.getStatus()).isEqualTo(200);

        // A plain non-upgrade method on the upgrade path keeps the signed
        // surface: the exemption is the GET upgrade shape, not the path alone.
        // アップグレード用パスでも通常のリクエストには署名を要求する。例外となるのは GET
        // のアップグレード要求という形式だけである。
        MockHttpServletRequest plainPost = request("POST",
                "/api/agent/web-shell/v1/sessions/s1/terminal");
        MockFilterChain postBlocked = new MockFilterChain();
        MockHttpServletResponse postResponse = new MockHttpServletResponse();
        filter.doFilter(plainPost, postResponse, postBlocked);
        assertThat(postResponse.getStatus()).isEqualTo(401);
        assertThat(postResponse.getContentAsString())
                .contains("authentication_required");
        assertThat(postBlocked.getRequest()).isNull();

        // The ticket-minting POST stays on the signed surface: without the
        // signature headers it is refused, not exempted.
        // チケットを発行する POST には引き続き署名が必要であり、署名ヘッダーがなければ拒否する。
        MockHttpServletRequest mint = request("POST",
                "/api/agent/web-shell/v1/sessions/terminal-ticket");
        MockFilterChain blocked = new MockFilterChain();
        MockHttpServletResponse mintResponse = new MockHttpServletResponse();
        filter.doFilter(mint, mintResponse, blocked);
        assertThat(mintResponse.getStatus()).isEqualTo(401);
        assertThat(mintResponse.getContentAsString())
                .contains("authentication_required");
        assertThat(blocked.getRequest()).isNull();
    }

    // 【補足】以下はテスト対象の生成と設定（open モード / signed モード）の補助メソッド。
    // BrokerSecurity は認証モードや鍵などのセキュリティ設定をまとめたもの。
    private static SignatureAuthFilter filter(BrokerSecurity security) {
        return new SignatureAuthFilter(security, JSON);
    }

    private static BrokerSecurity open() throws Exception {
        ServerProperties server = new ServerProperties();
        server.setAddress(InetAddress.getByName("127.0.0.1"));
        return new BrokerSecurity(new ManagedAgentProperties(), server, new WebMvcProperties());
    }

    private static BrokerSecurity signed() throws Exception {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getAuth().setMode("signed");
        properties.getAuth().setSigningKey(KEY);
        ServerProperties server = new ServerProperties();
        server.setAddress(InetAddress.getByName("127.0.0.1"));
        return new BrokerSecurity(properties, server, new WebMvcProperties());
    }

    // 【補足】現在時刻の UNIX 秒（署名のタイムスタンプ形式）。
    private static String now() {
        return Long.toString(System.currentTimeMillis() / 1000L);
    }

    // 【補足】sign() はクライアント側の署名計算をテスト内で再現したもの。引数の少ない版は本文なし・冪等キーなし・クエリなしの省略形。
    private static String sign(String method, String uri, String tenant,
            String actor, String timestamp) throws Exception {
        return sign(method, uri, tenant, actor, timestamp, new byte[0], null);
    }

    private static String sign(String method, String uri, String tenant,
            String actor, String timestamp, byte[] body, String idempotencyKey)
            throws Exception {
        return sign(method, uri, "", tenant, actor, timestamp, body,
                idempotencyKey);
    }

    // 【補足】署名の本体。正規化文字列（canonical）を組み立て、KEY で HMAC-SHA256 を計算して "v1=<16進>" を返す。
    // サーバー側の SignatureAuthFilter が同じ手順で計算した値と一致すれば認証成功となる。
    private static String sign(String method, String uri, String query,
            String tenant, String actor, String timestamp, byte[] body,
            String idempotencyKey) throws Exception {
        String canonical = "qwen-broker-auth-v1\n" + method + "\n" + uri
                + "\n" + (query == null ? "" : query) + "\n" + tenant + "\n"
                + actor + "\n" + timestamp + "\n" + sha256Hex(body) + "\n"
                + (idempotencyKey == null ? "" : idempotencyKey);
        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec(KEY.getBytes(StandardCharsets.UTF_8),
                "HmacSHA256"));
        return "v1=" + HexFormat.of().formatHex(
                mac.doFinal(canonical.getBytes(StandardCharsets.UTF_8)));
    }

    private static String sha256Hex(byte[] body) throws Exception {
        return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                .digest(body));
    }
}
