package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.ServletException;
import org.junit.jupiter.api.Test;
import org.springframework.mock.web.MockFilterChain;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;

import java.io.IOException;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: api/TenantContextFilter のテスト。
// このフィルターは公開 API のリクエストからテナント ID ヘッダー（TenantContextFilter.HEADER）を読み、形式を検証して
// TenantContext（テナント ID + アクター ID）をリクエスト属性（ATTRIBUTE）に格納する。後続のコントローラーはこれを参照して
// マルチテナントの分離（他テナントのデータに触れないこと）を行う。
// アクター ID は、前段の認証フィルター（SignatureAuthFilter など）が設定した信頼できる Principal
// （AuthenticatedTenantActor）からのみ採用し、そのテナントがヘッダーと一致する場合だけ受け入れる。
// 不正なテナント → 400 invalid_tenant、Principal のテナント不一致や不正なアクター → 403 actor_scope_mismatch。
class TenantContextFilterTest {
    private final TenantContextFilter filter = new TenantContextFilter(
            new ObjectMapper());

    // 【補足】ヘッダーと Principal のテナントが一致すれば、TenantContext にテナントとアクターが入り、同じリクエストが後続に渡されることを検証する。
    @Test
    void acceptsOnlyMatchingTrustedPrincipal() throws Exception {
        MockHttpServletRequest request = request("tenant-a");
        request.setUserPrincipal(actor("tenant-a", "actor-a"));
        MockFilterChain chain = new MockFilterChain();
        filter.doFilter(request, new MockHttpServletResponse(), chain);
        TenantContext context = (TenantContext) request.getAttribute(
                TenantContextFilter.ATTRIBUTE);
        assertThat(context.requireActorId()).isEqualTo("actor-a");
        assertThat(context.tenantId()).isEqualTo("tenant-a");
        assertThat(chain.getRequest()).isSameAs(request);
    }

    // 【補足】メールアドレス形式・1 文字・サロゲートペア文字（𝄞、UTF-16 で 2 単位）18 個（UTF-16 で 36 単位）といった
    // 境界上のアクター ID が受け入れられることを検証する。下の拒否テスト（19 個）と対になっている。
    @Test
    void acceptsTrustedActorIdsAtTheUnicodeBoundary() throws Exception {
        for (String actorId : new String[] {"alice@example.com", "a",
                "𝄞".repeat(18)}) {
            MockHttpServletRequest request = request("tenant-a");
            request.setUserPrincipal(actor("tenant-a", actorId));
            MockHttpServletResponse response = new MockHttpServletResponse();
            MockFilterChain chain = new MockFilterChain();
            filter.doFilter(request, response, chain);
            assertThat(chain.getRequest()).isSameAs(request);
            assertThat(response.getStatus()).isEqualTo(200);
            TenantContext context = (TenantContext) request.getAttribute(
                    TenantContextFilter.ATTRIBUTE);
            assertThat(context.requireActorId()).isEqualTo(actorId);
        }
    }

    // 【補足】X-Qwen-Actor-Id ヘッダーや、テナント情報を持たない普通の Principal（ラムダで作った java.security.Principal）は
    // アクターとして採用されないことを検証する。クライアントがヘッダーで任意のアクターを名乗れないようにするため。
    // その結果 requireActorId() は actor_required 例外を投げる。
    @Test
    void doesNotAcceptAHeaderOrAnUnscopedPrincipalAsActor()
            throws ServletException, IOException {
        MockHttpServletRequest request = request("tenant-a");
        request.addHeader("X-Qwen-Actor-Id", "actor-a");
        request.setUserPrincipal(() -> "actor-a");
        filter.doFilter(request, new MockHttpServletResponse(),
                new MockFilterChain());
        TenantContext context = (TenantContext) request.getAttribute(
                TenantContextFilter.ATTRIBUTE);
        assertThatThrownBy(context::requireActorId)
                .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                        assertThat(error.getCode()).isEqualTo("actor_required"));
    }

    // 【補足】次の場合に 403 actor_scope_mismatch で拒否し、後続に渡さないことを検証する:
    //   - Principal のテナント（tenant-b）とヘッダーのテナント（tenant-a）が違う（テナントヘッダーの偽装）
    //   - アクター ID に改行が含まれる（ログ偽装などの防止）
    //   - アクター ID が長すぎる（𝄞 19 個 / 37 個）
    @Test
    void rejectsTenantHeaderSpoofingAndInvalidActorScope()
            throws ServletException, IOException {
        for (AuthenticatedTenantActor actor : new AuthenticatedTenantActor[] {
                actor("tenant-b", "actor-a"), actor("tenant-a", "bad\nactor"),
                actor("tenant-a", "𝄞".repeat(19)),
                actor("tenant-a", "𝄞".repeat(37))
        }) {
            MockHttpServletRequest request = request("tenant-a");
            request.setUserPrincipal(actor);
            MockHttpServletResponse response = new MockHttpServletResponse();
            MockFilterChain chain = new MockFilterChain();
            filter.doFilter(request, response, chain);
            assertThat(response.getStatus()).isEqualTo(403);
            assertThat(response.getContentAsString())
                    .contains("actor_scope_mismatch");
            assertThat(chain.getRequest()).isNull();
        }
    }

    // 【補足】空白・スラッシュ・非 ASCII 文字を含む、または 37 文字以上のテナント ID を 400 invalid_tenant で拒否することを検証する。
    @Test
    void rejectsInvalidTenantHeaders() throws Exception {
        for (String tenant : new String[] {"tenant a", "tenant/a", "é",
                "t".repeat(37)}) {
            MockHttpServletResponse response = new MockHttpServletResponse();
            MockFilterChain chain = new MockFilterChain();
            filter.doFilter(request(tenant), response, chain);
            assertThat(response.getStatus()).isEqualTo(400);
            assertThat(response.getContentAsString()).contains("invalid_tenant");
            assertThat(chain.getRequest()).isNull();
        }
    }

    // 【補足】"/v1/agents" とその表記ゆれ（;jsessionid、;route=...、%61）もテナント必須の対象であること、
    // 一方で "/v1/agentsx" のように前方一致するだけの無関係なパスは対象外であることを検証する。
    @Test
    void scopesTheBareAgentCollectionRoute() throws Exception {
        for (String path : new String[] {"/v1/agents",
                "/v1/agents;jsessionid=abc", "/v1;route=public/agents",
                "/v1/%61gents"}) {
            MockHttpServletRequest bare = new MockHttpServletRequest("POST", path);
            MockHttpServletResponse response = new MockHttpServletResponse();
            MockFilterChain chain = new MockFilterChain();
            filter.doFilter(bare, response, chain);
            assertThat(response.getStatus()).isEqualTo(400);
            assertThat(response.getContentAsString()).contains("invalid_tenant");
            assertThat(chain.getRequest()).isNull();
        }

        MockHttpServletRequest unrelated = new MockHttpServletRequest("POST",
                "/v1/agentsx");
        MockFilterChain passed = new MockFilterChain();
        filter.doFilter(unrelated, new MockHttpServletResponse(), passed);
        assertThat(passed.getRequest()).isSameAs(unrelated);
    }

    @Test
    void exemptsTheTerminalUpgradeButNotTheTicketMint() throws Exception {
        // The upgrade carries its identity in the single-use ticket, not the
        // tenant header a browser WebSocket cannot set, so it must pass the
        // filter without one.
        // アップグレード時の識別情報は使い切りチケットに含まれる。ブラウザーの WebSocket が設定できない
        // テナントヘッダーを要求せず、フィルターを通過させる。
        MockHttpServletRequest upgrade = new MockHttpServletRequest("GET",
                "/api/agent/web-shell/v1/sessions/s1/terminal");
        MockFilterChain passed = new MockFilterChain();
        MockHttpServletResponse response = new MockHttpServletResponse();
        filter.doFilter(upgrade, response, passed);
        assertThat(passed.getRequest()).isSameAs(upgrade);
        assertThat(response.getStatus()).isEqualTo(200);

        // A plain non-upgrade method on the upgrade path keeps the header
        // filter: the exemption is the GET upgrade shape, not the path alone.
        // アップグレード用のパスでも通常のリクエストにはヘッダーフィルターを適用する。
        // 例外の条件はパスだけではなく GET のアップグレード要求という形式である。
        MockHttpServletRequest plainPost = new MockHttpServletRequest("POST",
                "/api/agent/web-shell/v1/sessions/s1/terminal");
        MockFilterChain postBlocked = new MockFilterChain();
        MockHttpServletResponse postResponse = new MockHttpServletResponse();
        filter.doFilter(plainPost, postResponse, postBlocked);
        assertThat(postResponse.getStatus()).isEqualTo(400);
        assertThat(postResponse.getContentAsString()).contains("invalid_tenant");
        assertThat(postBlocked.getRequest()).isNull();

        // The ticket-minting POST stays on the authenticated surface.
        // チケットを発行する POST は引き続き認証対象である。
        MockHttpServletRequest mint = new MockHttpServletRequest("POST",
                "/api/agent/web-shell/v1/sessions/terminal-ticket");
        MockFilterChain blocked = new MockFilterChain();
        MockHttpServletResponse mintResponse = new MockHttpServletResponse();
        filter.doFilter(mint, mintResponse, blocked);
        assertThat(mintResponse.getStatus()).isEqualTo(400);
        assertThat(mintResponse.getContentAsString()).contains("invalid_tenant");
        assertThat(blocked.getRequest()).isNull();
    }

    // 【補足】指定テナントのヘッダーを付けた公開 API（POST /v1/agents/sessions）リクエストを作る。
    private static MockHttpServletRequest request(String tenant) {
        MockHttpServletRequest request = new MockHttpServletRequest(
                "POST", "/v1/agents/sessions");
        request.addHeader(TenantContextFilter.HEADER, tenant);
        return request;
    }

    // 【補足】認証フィルターが設定する「信頼できる Principal」を匿名クラスで模擬する補助メソッド。
    private static AuthenticatedTenantActor actor(String tenant,
            String actorId) {
        return new AuthenticatedTenantActor() {
            @Override
            public String getName() {
                return actorId;
            }

            @Override
            public String tenantId() {
                return tenant;
            }

            @Override
            public String actorId() {
                return actorId;
            }
        };
    }
}
