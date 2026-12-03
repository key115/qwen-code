package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitTransactionRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ToolPublicationContract;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationAdmissionStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationDataStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.util.List;
import java.util.Objects;
import java.util.concurrent.Semaphore;
import java.util.function.Supplier;

// 【補足】このファイルの役割: 「ツール公開（tool publication）」の内部 API。ランタイム（ワーカー）で実行した
// Shell / Monitor ツールの出力（標準出力・標準エラーなど）を、このサーバー側のストレージへ分割アップロードして
// 保存し、後で会話の結果として確定（commit）させる。経路は /internal/managed-tool-publications/v1/sessions/{sessionId}。
// おおまかな流れ（呼び出し元はワーカー側の Qwen Code。メッセージ形式は contracts の ToolPublicationContract）:
//   1. grants: セッションの書き手（writer token）が公開用トークン（publication token）を得る
//   2. segments / resources: 出力を最大 16 MiB ずつのセグメントやリソースとしてアップロードする
//   3. streams/.../seal: ストリームを締め切る（セグメント数・総バイト数・ダイジェストで欠落や改ざんを検出）
//   4. finish: 公開を完了する。operations/... で状態確認・復旧（recover）ができる
//   5. admissions/prepare → receipts/verify → receipts/commit: 会話のトランザクションへ結果を確定させる
//   6. range: 保存済み出力の一部（offset/length）を読み出す
// 応答の state が PENDING（処理中）なら 202、完了なら 200 を返す（producerResponse）。
// 同時処理数はセマフォで制限し、上限を超えたら 429 を返す（limited）。
// qwen.managed-agent.tool-publication.enabled=true のときだけ有効。
@RestController
@ConditionalOnProperty(prefix = "qwen.managed-agent.tool-publication",
        name = "enabled", havingValue = "true")
@RequestMapping("/internal/managed-tool-publications/v1/sessions/{sessionId}")
public class ToolPublicationController {
    public static final String PUBLICATION_TOKEN_HEADER = "X-Qwen-Tool-Publication-Token";
    public static final String OPERATION_ID_HEADER = "X-Qwen-Tool-Publication-Operation";
    private static final ObjectMapper JSON = new ObjectMapper();
    private final ToolPublicationStore grants;
    private final ToolPublicationDataStore data;
    private final ToolPublicationAdmissionStore admissions;
    // 【補足】同時に処理できる要求数の上限（設定 entryConcurrency）。大きな本文を読む要求が殺到して
    // メモリやスレッドを使い切るのを防ぐ。
    private final Semaphore entries;

    public ToolPublicationController(ToolPublicationStore grants,
            ToolPublicationDataStore data, ToolPublicationAdmissionStore admissions,
            ManagedAgentProperties properties) {
        this.grants = Objects.requireNonNull(grants);
        this.data = Objects.requireNonNull(data);
        this.admissions = Objects.requireNonNull(admissions);
        this.entries = new Semaphore(properties.getToolPublication().getEntryConcurrency());
    }

    private ResponseEntity<JsonNode> producerResponse(JsonNode result) {
        return ResponseEntity.status("PENDING".equals(result.path("state").asText())
                        ? HttpStatus.ACCEPTED : HttpStatus.OK)
                .header(HttpHeaders.CACHE_CONTROL, "no-store").body(result);
    }

    // 【補足】公開用トークンの発行・更新。本文の sessionKey がパスのテナント・セッションと一致するか先に確認する（requireScope）。
    @PostMapping("/grants")
    public JsonNode grant(TenantContext tenant, @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken,
            @RequestHeader(value = PUBLICATION_TOKEN_HEADER, required = false) String publicationToken,
            HttpServletRequest request) throws IOException {
        return limited(() -> {
            JsonNode body = ToolPublicationContract.readJson(read(request, 64 * 1024));
            requireScope(tenant, sessionId, body.path("sessionKey"));
            return grants.apply(body, writerToken, publicationToken);
        });
    }

    @PostMapping("/publications/{publicationId}/segments/{streamId}/{ordinal}")
    public ResponseEntity<JsonNode> segment(TenantContext tenant, @PathVariable String sessionId,
            @PathVariable String publicationId, @PathVariable String streamId,
            @PathVariable int ordinal, @RequestParam String workspaceId,
            @RequestHeader(PUBLICATION_TOKEN_HEADER) String token,
            @RequestHeader(OPERATION_ID_HEADER) String operationId,
            @RequestHeader(value = "X-Qwen-Tool-Segment-Digest", required = false) String digest,
            HttpServletRequest request) throws IOException {
        return producerResponse(limited(() -> {
            JsonNode key = scope(tenant, workspaceId, sessionId);
            byte[] bytes = read(request, 16 * 1024 * 1024);
            return data.publishSegment(key, publicationId, token,
                    operationId, streamId, ordinal, bytes, digest);
        }));
    }

    @PostMapping("/publications/{publicationId}/resources/{kind}/{slot}")
    public ResponseEntity<JsonNode> resource(TenantContext tenant, @PathVariable String sessionId,
            @PathVariable String publicationId, @PathVariable String kind,
            @PathVariable String slot, @RequestParam String workspaceId,
            @RequestHeader(PUBLICATION_TOKEN_HEADER) String token,
            @RequestHeader(OPERATION_ID_HEADER) String operationId,
            HttpServletRequest request) throws IOException {
        return producerResponse(limited(() -> {
            JsonNode key = scope(tenant, workspaceId, sessionId);
            byte[] bytes = read(request, 16 * 1024 * 1024);
            return data.publishResource(key, publicationId, token,
                    operationId, slot, kind, bytes);
        }));
    }

    @PostMapping("/publications/{publicationId}/streams/{streamId}/seal")
    public ResponseEntity<JsonNode> seal(TenantContext tenant, @PathVariable String sessionId,
            @PathVariable String publicationId, @PathVariable String streamId,
            @RequestParam String workspaceId,
            @RequestHeader(PUBLICATION_TOKEN_HEADER) String token,
            @RequestHeader(OPERATION_ID_HEADER) String operationId,
            HttpServletRequest request) throws IOException {
        return producerResponse(limited(() -> {
            JsonNode body = ToolPublicationContract.readJson(read(request, 64 * 1024));
            JsonNode key = scope(tenant, workspaceId, sessionId);
            return data.seal(key, publicationId, token, operationId,
                    streamId, body.path("segmentCount").asInt(-1),
                    body.path("byteLength").asLong(-1), body.path("digest").asText(null));
        }));
    }

    @PostMapping("/publications/{publicationId}/streams/{streamId}/prefix")
    public ResponseEntity<JsonNode> prefix(TenantContext tenant, @PathVariable String sessionId,
            @PathVariable String publicationId, @PathVariable String streamId,
            @RequestParam String workspaceId,
            @RequestHeader(PUBLICATION_TOKEN_HEADER) String token,
            @RequestHeader(OPERATION_ID_HEADER) String operationId) {
        JsonNode key = scope(tenant, workspaceId, sessionId);
        return producerResponse(limited(() -> data.prefix(key, publicationId, token,
                operationId, streamId)));
    }

    @PostMapping("/publications/{publicationId}/finish")
    public ResponseEntity<JsonNode> finish(TenantContext tenant, @PathVariable String sessionId,
            @PathVariable String publicationId, @RequestParam String workspaceId,
            @RequestHeader(PUBLICATION_TOKEN_HEADER) String token,
            @RequestHeader(OPERATION_ID_HEADER) String operationId,
            HttpServletRequest request) throws IOException {
        return producerResponse(limited(() -> {
            byte[] body = read(request, 2 * 1024 * 1024);
            JsonNode key = scope(tenant, workspaceId, sessionId);
            return data.finish(key, publicationId, token, operationId, body);
        }));
    }

    @GetMapping("/publications/{publicationId}/operations/{operationId}")
    public JsonNode status(TenantContext tenant, @PathVariable String sessionId,
            @PathVariable String publicationId, @PathVariable String operationId,
            @RequestParam String workspaceId,
            @RequestHeader(PUBLICATION_TOKEN_HEADER) String token) {
        return limited(() -> data.operationStatus(scope(tenant, workspaceId, sessionId),
                publicationId, token, operationId));
    }

    @PostMapping("/publications/{publicationId}/operations/{operationId}/recover")
    public JsonNode recover(TenantContext tenant, @PathVariable String sessionId,
            @PathVariable String publicationId, @PathVariable String operationId,
            @RequestParam String workspaceId,
            @RequestHeader(PUBLICATION_TOKEN_HEADER) String token) {
        return limited(() -> data.recoverOperation(scope(tenant, workspaceId, sessionId),
                publicationId, token, operationId));
    }

    @GetMapping("/publications/{publicationId}/finished")
    public JsonNode finished(TenantContext tenant, @PathVariable String sessionId,
            @PathVariable String publicationId, @RequestParam String workspaceId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken) {
        return limited(() -> data.finished(scope(tenant, workspaceId, sessionId),
                publicationId, writerToken));
    }

    @PostMapping("/publications/{publicationId}/admissions/prepare")
    public JsonNode admission(TenantContext tenant, @PathVariable String sessionId,
            @PathVariable String publicationId, @RequestParam String workspaceId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken,
            @RequestHeader("X-Qwen-Managed-Writer-Id") String writerId,
            @RequestHeader("X-Qwen-Managed-Writer-Generation") long writerGeneration,
            HttpServletRequest request) {
        return limited(() -> data.prepareAdmission(scope(tenant, workspaceId, sessionId),
                publicationId, writerId, writerGeneration, writerToken,
                ToolPublicationContract.readJson(read(request, 2 * 1024 * 1024))));
    }

    @PostMapping("/receipts/verify")
    public JsonNode verifyReceipt(TenantContext tenant, @PathVariable String sessionId,
            @RequestParam String workspaceId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken,
            HttpServletRequest request) {
        return limited(() -> admissions.verifyReceipt(scope(tenant, workspaceId, sessionId),
                writerToken, ToolPublicationContract.readJson(read(request, 64 * 1024))));
    }

    // 【補足】公開結果を会話のトランザクションとして確定する。ライフサイクル操作中であれば
    // X-Qwen-Lifecycle-* ヘッダーを引き継ぎ、ManagedSessionStoreController と同じ規則で権限を解釈する。
    @PostMapping("/publications/{publicationId}/receipts/commit")
    public JsonNode commitReceipt(TenantContext tenant, @PathVariable String sessionId,
            @PathVariable String publicationId, @RequestParam String workspaceId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken,
            HttpServletRequest request) {
        return limited(() -> {
            JsonNode body = ToolPublicationContract.readJson(read(request, 8 * 1024 * 1024));
            try {
                CommitTransactionRequest commit = JSON.treeToValue(body, CommitTransactionRequest.class);
                HttpHeaders headers = new HttpHeaders();
                for (String header : List.of(RuntimeLifecycleAuthority.OPERATION_HEADER,
                        RuntimeLifecycleAuthority.GENERATION_HEADER)) {
                    if (request.getHeader(header) != null) {
                        headers.set(header, request.getHeader(header));
                    }
                }
                return admissions.commitReceipt(scope(tenant, workspaceId, sessionId),
                        publicationId, writerToken, commit, ManagedSessionStoreController.lifecycleAuthority(headers));
            } catch (IOException error) {
                throw new UncheckedIOException(error);
            }
        });
    }

    @PostMapping(value = "/publications/{publicationId}/range",
            produces = MediaType.APPLICATION_OCTET_STREAM_VALUE)
    public ResponseEntity<byte[]> range(TenantContext tenant, @PathVariable String sessionId,
            @PathVariable String publicationId, @RequestParam String workspaceId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken,
            HttpServletRequest request) throws IOException {
        byte[] bytes = limited(() -> {
            JsonNode body = ToolPublicationContract.readJson(read(request, 64 * 1024));
            JsonNode offset = body.path("offset");
            JsonNode length = body.path("length");
            if (!offset.isIntegralNumber() || !offset.canConvertToLong()
                    || !length.isIntegralNumber() || !length.canConvertToInt()) {
                throw new IllegalArgumentException("Invalid publication range");
            }
            return data.readRange(scope(tenant, workspaceId, sessionId),
                    publicationId, writerToken, body.path("manifestRef"), body.path("expectedIdentity"),
                    body.path("streamId").asText(), offset.longValue(), length.intValue());
        });
        return ResponseEntity.ok().header(HttpHeaders.CACHE_CONTROL, "no-store")
                .contentType(MediaType.APPLICATION_OCTET_STREAM).body(bytes);
    }

    // 【補足】セマフォの許可を待たずに取得（tryAcquire）できなければ即 429。取得できたら処理し、finally で必ず返却する。
    // Supplier<T> は「引数なしで T を返す関数」を表す関数型インターフェース（ラムダ式で渡している）。
    private <T> T limited(Supplier<T> operation) {
        if (!entries.tryAcquire()) {
            throw new ManagedAgentException(429,
                    "managed_tool_publication_busy", "Tool publication entry capacity is exhausted");
        }
        try {
            return operation.get();
        } finally {
            entries.release();
        }
    }

    // 【補足】本文を上限 + 1 バイトまで読み、上限を超えていれば 413。
    // ラムダ内ではチェック例外（IOException）を投げられないので UncheckedIOException に包む。
    private static byte[] read(HttpServletRequest request, int maximum) {
        try {
            byte[] body = request.getInputStream().readNBytes(maximum + 1);
            if (body.length > maximum) {
                throw new ManagedAgentException(413,
                        "managed_tool_publication_too_large", "Tool publication body exceeds its limit");
            }
            return body;
        } catch (IOException error) {
            throw new UncheckedIOException(error);
        }
    }

    // 【補足】ストアへ渡す「どのテナント・ワークスペース・セッションの公開か」を表す JSON キー。
    private static JsonNode scope(TenantContext tenant, String workspaceId, String sessionId) {
        return JSON.createObjectNode().put("tenantId", tenant.tenantId())
                .put("workspaceId", workspaceId).put("sessionId", sessionId);
    }

    // 【補足】範囲の不一致は、存在を推測させないよう 403 ではなく 404 にしている【推測】。
    private static void requireScope(TenantContext tenant, String sessionId, JsonNode key) {
        if (!tenant.tenantId().equals(key.path("tenantId").asText())
                || !sessionId.equals(key.path("sessionId").asText())) {
            throw new ManagedAgentException(404,
                    "managed_tool_publication_scope", "Publication Session scope conflicts");
        }
    }
}
