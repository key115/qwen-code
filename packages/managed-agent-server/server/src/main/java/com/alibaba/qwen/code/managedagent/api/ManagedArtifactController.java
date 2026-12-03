package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.artifact.ManagedArtifactService;
import com.alibaba.qwen.code.managedagent.model.ApiModels.ArtifactResponse;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicList;
import com.alibaba.qwen.code.managedagent.model.ApiModels.ToolResultResponse;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellArtifactQueryRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellArtifactRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellPage;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellToolResultRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellWorkspaceArtifactQueryRequest;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import jakarta.servlet.http.HttpServletResponse;
import jakarta.validation.Valid;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.io.IOException;

// 【補足】このファイルの役割: セッションで生成された「成果物（artifact）」とツール実行結果（tool result）を
// 参照する REST API。実処理は ManagedArtifactService に委ねる。
// - PUBLIC（/v1/agents/sessions/{sessionId}/...）: 公開 API。GET + パス変数。
// - WEB（/api/agent/web-shell/v1/...）: ブラウザの Web Shell 向け。POST + JSON 本文。
// 成果物の中身は利用者固有のデータなので、応答はすべて Cache-Control: private, no-store
// （プロキシやブラウザにキャッシュさせない）にしている。
@RestController
public class ManagedArtifactController {
    private static final String PUBLIC = "/v1/agents/sessions/{sessionId}";
    private static final String WEB = "/api/agent/web-shell/v1";
    private final ManagedArtifactService service;

    public ManagedArtifactController(ManagedArtifactService service) {
        this.service = service;
    }

    @GetMapping(PUBLIC + "/items/{itemId}/tool-result")
    public ResponseEntity<ToolResultResponse> result(TenantContext tenant,
            @PathVariable String sessionId, @PathVariable String itemId) {
        return metadata(service.result(tenant, sessionId, itemId));
    }

    @GetMapping(PUBLIC + "/artifacts")
    public ResponseEntity<PublicList<ArtifactResponse>> artifacts(TenantContext tenant,
            @PathVariable String sessionId, @RequestParam(required = false) String cursor,
            @RequestParam(defaultValue = "20") int limit) {
        var page = service.page(tenant, sessionId, cursor, limit);
        return metadata(new PublicList<>("list", page.data(), page.hasMore(), page.nextCursor()));
    }

    @GetMapping(PUBLIC + "/artifacts/{artifactId}")
    public ResponseEntity<ArtifactResponse> artifact(TenantContext tenant,
            @PathVariable String sessionId, @PathVariable String artifactId) {
        return metadata(service.artifact(tenant, sessionId, artifactId));
    }

    // 【補足】成果物本体をダウンロードする。HTTP の部分取得（Range / If-Range）と条件付き取得（If-Match）に対応し、
    // 大きなファイルの途中再開や、取得中に内容が変わっていないかの確認ができる。
    // 本文はサービスが HttpServletResponse に直接ストリーミングで書き込むため、戻り値は void。
    // no-transform はプロキシによる圧縮などの変換を禁止し、Range のバイト位置がずれないようにする。
    @GetMapping(PUBLIC + "/artifacts/{artifactId}/content")
    public void content(TenantContext tenant, @PathVariable String sessionId,
            @PathVariable String artifactId, @RequestParam(required = false) String revision,
            @RequestHeader(value = "Range", required = false) String range,
            @RequestHeader(value = "If-Match", required = false) String ifMatch,
            @RequestHeader(value = "If-Range", required = false) String ifRange,
            HttpServletResponse response) throws IOException {
        response.setHeader("Cache-Control", "private, no-store, no-transform");
        service.content(tenant, sessionId, artifactId, revision, range, ifMatch, ifRange, response);
    }

    @PostMapping(WEB + "/tool-results/get")
    public ResponseEntity<ToolResultResponse> webResult(TenantContext tenant,
            @Valid @RequestBody WebShellToolResultRequest request) {
        return metadata(service.result(tenant, request.sessionId(), request.itemId()));
    }

    @PostMapping(WEB + "/artifacts/get")
    public ResponseEntity<ArtifactResponse> webArtifact(TenantContext tenant,
            @Valid @RequestBody WebShellArtifactRequest request) {
        return metadata(service.artifact(tenant, request.sessionId(), request.artifactId()));
    }

    @PostMapping(WEB + "/artifacts/query")
    public ResponseEntity<WebShellPage<ArtifactResponse>> webArtifacts(TenantContext tenant,
            @Valid @RequestBody WebShellArtifactQueryRequest request) {
        return metadata(service.page(tenant, request.sessionId(), request.cursor(),
                request.limit() == null ? 20 : request.limit()));
    }

    @PostMapping(WEB + "/workspaces/artifacts/query")
    public ResponseEntity<WebShellPage<ArtifactResponse>> webWorkspaceArtifacts(TenantContext tenant,
            @Valid @RequestBody WebShellWorkspaceArtifactQueryRequest request,
            HttpServletResponse response) {
        // TenantContextFilter pre-sets no-store on /workspaces/ paths.
        // setHeader replaces that value; ResponseEntity.cacheControl()
        // would add a second one, because Spring writes entity headers
        // with addHeader.
        //
        // 日本語
        // TenantContextFilter は /workspaces/ 配下に
        // no-store を設定済み。setHeader はこの値を置き換えるが、
        // ResponseEntity.cacheControl() を使うと Spring が
        // addHeader でエンティティのヘッダーを書き込むため二重になる。
        response.setHeader("Cache-Control", "no-store");
        return ResponseEntity.ok()
                .body(service.workspacePage(tenant, request.workspaceId(), request.cursor(),
                        request.limit() == null ? 20 : request.limit()));
    }

    // 【補足】メタデータ応答の共通化。<T> はジェネリックメソッドの型パラメーター（Java と同じ書き方）。
    private static <T> ResponseEntity<T> metadata(T body) {
        return ResponseEntity.ok().header("Cache-Control", "private, no-store").body(body);
    }
}
