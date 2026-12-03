package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration;
import com.alibaba.qwen.code.managedagent.persistence.ExternalStorageRegistrationStore;
import com.alibaba.qwen.code.managedagent.persistence.ExternalWorkspaceMaterializationStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.fasterxml.jackson.core.JsonParser;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.boot.autoconfigure.web.ServerProperties;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RestController;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;

// 【補足】このファイルの役割: 外部ワークスペース（external-workspace ランタイム）用の運用者向け内部 API。
//   - POST /internal/managed-workspaces/v1/storage:register-external
//       外部ストレージ（の識別情報と別名 alias）をテナントに登録する
//   - POST /internal/managed-workspaces/v1/workspace:materialize-external
//       登録済みの別名から外部ワークスペースを実体化（作成）する
// どちらも requireOperator() で「ループバック（127.0.0.1/::1）からの接続で、Runtime Broker のトークンを持つ運用者」
// だけに制限する。実処理は persistence パッケージの ExternalStorageRegistrationStore /
// ExternalWorkspaceMaterializationStore に委ね、idempotencyKey（冪等キー）で再送時の二重登録を防ぐ。
@RestController
public final class ExternalStorageRegistrationController {
    private final ExternalStorageRegistrationStore store;
    private final ExternalWorkspaceMaterializationStore workspaces;
    private final ManagedAgentProperties properties;
    private final ServerProperties server;
    // 【補足】本文は Spring の自動変換を使わず、厳格な設定の ObjectMapper で自前に解析する:
    // 重複キー・未知のプロパティ・末尾の余分なトークン・小数の整数扱いをすべて拒否する。
    private final ObjectMapper json = new ObjectMapper()
            .enable(JsonParser.Feature.STRICT_DUPLICATE_DETECTION)
            .enable(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES)
            .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
            .disable(DeserializationFeature.ACCEPT_FLOAT_AS_INT);

    public ExternalStorageRegistrationController(ExternalStorageRegistrationStore store,
            ExternalWorkspaceMaterializationStore workspaces, ManagedAgentProperties properties, ServerProperties server) {
        this.store = store;
        this.workspaces = workspaces;
        this.properties = properties;
        this.server = server;
    }

    public record Request(ExternalStorageRegistration.ExternalStorageIdentity identity,
            ExternalStorageRegistration.StorageAlias alias, String idempotencyKey, String requestId) {
    }

    @PostMapping(value = "/internal/managed-workspaces/v1/storage:register-external", consumes = "application/json")
    public ResponseEntity<ExternalStorageRegistrationStore.Receipt> register(
            HttpServletRequest request, HttpServletResponse response) throws IOException {
        response.setHeader("Cache-Control", "no-store");
        requireOperator(request);
        String tenant = request.getHeader(TenantContextFilter.HEADER);
        // 【補足】上限 16 KiB + 1 バイトまで読み、超えていれば 413。巨大な本文でメモリを使い切られるのを防ぐ。
        byte[] bytes = request.getInputStream().readNBytes(16385);
        if (bytes.length > 16384) {
            throw new RuntimeBrokerException(413, "payload_too_large", "Registration payload exceeds the limit.", false);
        }
        Request input;
        ExternalStorageRegistration registration;
        try {
            input = json.readValue(bytes, Request.class);
            if (input == null || input.requestId() != null && !input.requestId().matches("[\\x21-\\x7e]{1,128}")) {
                throw new IllegalArgumentException();
            }
            registration = new ExternalStorageRegistration(input.identity(), input.alias());
        } catch (IOException | IllegalArgumentException error) {
            throw new RuntimeBrokerException(400, "invalid_external_storage_registration",
                    "Invalid external storage registration.", false);
        }
        RequestIdFilter.useClientId(request, response, input.requestId());
        return ResponseEntity.ok().cacheControl(CacheControl.noStore())
                .body(store.registerExternalStorage(tenant, input.idempotencyKey(), registration));
    }

    public record MaterializeRequest(String registeredAliasId, String displayName, String ownerActorId,
            String idempotencyKey, String requestId) {
    }

    @PostMapping(value = "/internal/managed-workspaces/v1/workspace:materialize-external", consumes = "application/json")
    public ResponseEntity<ExternalWorkspaceMaterializationStore.Receipt> materialize(
            HttpServletRequest request, HttpServletResponse response) throws IOException {
        response.setHeader("Cache-Control", "no-store");
        requireOperator(request);
        byte[] bytes = request.getInputStream().readNBytes(16385);
        if (bytes.length > 16384) {
            throw new RuntimeBrokerException(413, "payload_too_large", "Materialization payload exceeds the limit.", false);
        }
        MaterializeRequest input;
        try {
            input = json.readValue(bytes, MaterializeRequest.class);
            if (input == null || input.requestId() != null && !input.requestId().matches("[\\x21-\\x7e]{1,128}")) {
                throw new IllegalArgumentException();
            }
        } catch (IOException | IllegalArgumentException error) {
            throw new RuntimeBrokerException(400, "invalid_external_workspace_materialization",
                    "Invalid external Workspace materialization.", false);
        }
        RequestIdFilter.useClientId(request, response, input.requestId());
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(workspaces.materialize(
                request.getHeader(TenantContextFilter.HEADER), input.registeredAliasId(), input.displayName(),
                input.ownerActorId(), input.idempotencyKey()));
    }

    // 【補足】運用者認可。次の条件をすべて満たさなければ 403:
    //   - 内部サーバー用ポート（設定時）またはループバックにバインドしたサーバーで受けたリクエスト
    //   - ローカル側・リモート側のアドレスがともにループバック
    //   - Authorization: Bearer <Runtime Broker トークン> が一致
    // トークン比較は MessageDigest.isEqual（一定時間比較）で、タイミング攻撃による推測を防ぐ。
    private void requireOperator(HttpServletRequest request) {
        var internal = properties.getInternalServer();
        boolean loopbackListener = internal.getPort() > 0
                ? request.getLocalPort() == internal.getPort() && loopback(internal.getAddress())
                : server.getAddress() != null && server.getAddress().isLoopbackAddress();
        String token = properties.getRuntimeBroker().getToken();
        String authorization = request.getHeader("Authorization");
        if (!loopbackListener || !loopback(request.getLocalAddr()) || !loopback(request.getRemoteAddr())
                || token == null || token.isBlank() || authorization == null || authorization.length() > 4096
                || !MessageDigest.isEqual(("Bearer " + token).getBytes(StandardCharsets.UTF_8),
                        authorization.getBytes(StandardCharsets.UTF_8))) {
            throw new RuntimeBrokerException(403, "operator_credential_required",
                    "External storage operations require a loopback operator credential.", false);
        }
    }

    private static boolean loopback(String address) {
        return "127.0.0.1".equals(address) || "::1".equals(address) || "0:0:0:0:0:0:0:1".equals(address);
    }
}
