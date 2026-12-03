package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.security.PublicSurface;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceActor;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceValues;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

import java.io.IOException;
import java.security.Principal;

// 【補足】このファイルの役割: リクエストごとに「どのテナント（tenantId）の、どの利用者（actorId）か」を決め、
// TenantContext としてリクエスト属性に保存するサーブレットフィルター（OncePerRequestFilter = 1 リクエストに 1 回だけ動く）。
// - tenantId は X-Qwen-Tenant-Id ヘッダーから取る（不正なら 400 invalid_tenant）。
// - actorId は前段の認証フィルター（SignatureAuthFilter.java / TrustedActorHeaderFilter.java）が
//   UserPrincipal として設定した AuthenticatedTenantActor から取る。テナントが一致しなければ 403。
// - 保存した TenantContext は TenantContextArgumentResolver.java がコントローラーの引数に注入する。
// これにより、各コントローラーは tenantId/actorId で他テナント・他人のデータを触れないよう絞り込める。
@Component
public class TenantContextFilter extends OncePerRequestFilter {
    public static final String HEADER = "X-Qwen-Tenant-Id";
    public static final String ATTRIBUTE = TenantContext.class.getName();
    private static final String MANAGED_SESSION_STORE_PREFIX =
            "/internal/managed-session-store/v1/";
    private static final String TOOL_PUBLICATION_PREFIX =
            "/internal/managed-tool-publications/v1/";
    private static final String MANAGED_CHANNELS_PREFIX =
            "/internal/managed-channels/v1/";
    private static final String MANAGED_WORKSPACES_PREFIX =
            "/internal/managed-workspaces/v1/";
    private static final String MANAGED_CLIENT_FILES_PREFIX =
            "/internal/managed-client-files/v1/";
    private final ObjectMapper objectMapper;

    public TenantContextFilter(@Qualifier("managedAgentObjectMapper") ObjectMapper objectMapper) {
        this.objectMapper = objectMapper;
    }

    // 【補足】このフィルターを適用しないリクエストを判定する（true = 素通し）。
    // 公開 API（PublicSurface.covers）と、テナント付きの内部 API（各 *_PREFIX）だけが対象。
    @Override
    protected boolean shouldNotFilter(HttpServletRequest request) {
        String path = PublicSurface.pathWithinApplication(request);
        // The terminal upgrade carries its identity in the single-use ticket,
        // not the tenant header a browser WebSocket cannot set.
        //
        // 日本語
        // ブラウザーの WebSocket ではテナントヘッダーを設定できない。
        // 端末のアップグレードでは使い捨てチケットが識別情報を伝える。
        if (PublicSurface.terminalUpgrade(request)) {
            return true;
        }
        // The client-files MCP leg carries no tenant context: the binding is
        // resolved by Session and the relay credential is the only admission.
        //
        // 日本語
        // クライアントファイルの MCP 側の経路にはテナントコンテキストを持たせない。
        // Session から紐付けを解決し、中継認証情報だけで受け付けを判定する。
        if (path.startsWith(MANAGED_CLIENT_FILES_PREFIX)) {
            return true;
        }
        return !PublicSurface.covers(path)
                && !path.startsWith(MANAGED_SESSION_STORE_PREFIX)
                && !path.startsWith(TOOL_PUBLICATION_PREFIX)
                && !path.startsWith(MANAGED_CHANNELS_PREFIX)
                && !path.startsWith(MANAGED_WORKSPACES_PREFIX);
    }

    // 【補足】処理の流れ:
    //   1. ワークスペースやセッションストアなど機密性の高い経路には Cache-Control: no-store を付ける
    //   2. テナントヘッダーを検証（不正なら 400 を書いて終了。chain.doFilter を呼ばないので後続は動かない）
    //   3. 認証済みの利用者がいればテナント一致と actorId の形式を検証（不正なら 403）
    //   4. TenantContext をリクエスト属性に保存して後続へ渡す（未認証なら actorId は null）
    @Override
    protected void doFilterInternal(HttpServletRequest request,
            HttpServletResponse response, FilterChain chain)
            throws ServletException, IOException {
        String path = PublicSurface.pathWithinApplication(request);
        if (path.startsWith(MANAGED_SESSION_STORE_PREFIX)
                || path.startsWith(TOOL_PUBLICATION_PREFIX)
                || path.startsWith(MANAGED_CHANNELS_PREFIX)
                || path.startsWith(MANAGED_WORKSPACES_PREFIX)
                || path.startsWith("/v1/agents/workspaces")
                || path.startsWith("/api/agent/web-shell/v1/workspaces/")) {
            response.setHeader(HttpHeaders.CACHE_CONTROL, "no-store");
        }
        String tenantId = request.getHeader(HEADER);
        if (!WorkspaceValues.isTenantIdentifier(tenantId)) {
            response.setStatus(HttpServletResponse.SC_BAD_REQUEST);
            response.setContentType(MediaType.APPLICATION_JSON_VALUE);
            objectMapper.writeValue(response.getOutputStream(),
                    ApiExceptionHandler.envelope(request, "invalid_tenant",
                            HEADER + " is required and must contain 1-36"
                                    + " safe characters."));
            return;
        }
        Principal principal = request.getUserPrincipal();
        String actorId = null;
        if (principal instanceof AuthenticatedTenantActor actor) {
            String claimedActorId = actor.actorId();
            if (!tenantId.equals(actor.tenantId())
                    || !validActorId(tenantId, claimedActorId)) {
                response.setStatus(HttpServletResponse.SC_FORBIDDEN);
                response.setContentType(MediaType.APPLICATION_JSON_VALUE);
                objectMapper.writeValue(response.getOutputStream(),
                        ApiExceptionHandler.envelope(request,
                                "actor_scope_mismatch",
                                "Authenticated actor scope is invalid."));
                return;
            }
            actorId = claimedActorId;
        }
        request.setAttribute(ATTRIBUTE, new TenantContext(tenantId, actorId));
        chain.doFilter(request, response);
    }

    // 【補足】WorkspaceActor のコンストラクターが形式検証を行うので、生成に成功するかで妥当性を判定している。
    private static boolean validActorId(String tenantId, String actorId) {
        try {
            new WorkspaceActor(tenantId, actorId);
            return true;
        } catch (IllegalArgumentException error) {
            return false;
        }
    }
}
