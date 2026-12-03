package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitResource;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.StoredResource;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.TransactionPage;
import com.alibaba.qwen.code.managedagent.contracts.sidequery.ManagedSideQueryModels.Claim;
import com.alibaba.qwen.code.managedagent.contracts.sidequery.ManagedSideQueryModels.FrozenInput;
import com.alibaba.qwen.code.managedagent.contracts.sidequery.ManagedSideQueryModels.InputPublication;
import com.alibaba.qwen.code.managedagent.contracts.sidequery.ManagedSideQueryModels.Query;
import com.alibaba.qwen.code.managedagent.contracts.sidequery.ManagedSideQueryModels.ResultUpdate;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.repository.ManagedSideQueries;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotNull;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import java.util.Map;

// 【補足】このファイルの役割: サイドクエリを実行する Harness（ワーカー）向けの内部 API。
// 経路は /internal/managed-session-store/v1/sessions/{sessionId}/side-queries/{queryId}/...。
// すべての要求に Claim（処理権: どの Harness インスタンスが実行中か）を含め、ManagedSideQueries が毎回照合する。
// 処理権を失った古い実行者は読み書きできない。おおまかな実行の流れ:
//   1. input / transactions / resources/read / model-config: 受付時に凍結した入力、会話履歴、リソース、モデル設定を読む
//   2. resources/stage → input-ready: 実行に使う入力を確定して公開する
//   3. running: 実行開始を記録、heartbeat: 実行中であることを定期的に知らせる（途絶えると処理権を失う【推測】）
//   4. result: 結果（途中経過を含む）を書き戻す。利用者側は ManagedSideQueryController の SSE でそれを受け取る
// qwen.managed-agent.session-store.enabled=true のときだけ有効。
@RestController
@ConditionalOnProperty(prefix = "qwen.managed-agent.session-store", name = "enabled", havingValue = "true")
@RequestMapping("/internal/managed-session-store/v1/sessions/{sessionId}/side-queries/{queryId}")
public class ManagedSideQueryStoreController {
    private final ManagedSideQueries queries;

    public ManagedSideQueryStoreController(ManagedSideQueries queries) { this.queries = queries; }

    // 【補足】各エンドポイントの要求本文。どれも Claim を必須（@NotNull）にしている。
    public record Claimed(@NotNull Claim claim) { }
    public record Transactions(@NotNull Claim claim, long afterRevision, int limit) { }
    public record ResourceRead(@NotNull Claim claim, String resourceId) { }
    public record Stage(@NotNull Claim claim, @NotNull CommitResource resource) { }
    public record Publish(@NotNull Claim claim, @NotNull InputPublication publication) { }
    public record Result(@NotNull Claim claim, @NotNull ResultUpdate update) { }

    @PostMapping("/input")
    public FrozenInput input(TenantContext tenant, @PathVariable String sessionId, @PathVariable String queryId,
            @Valid @RequestBody Claimed request) {
        return queries.frozen(tenant.tenantId(), sessionId, queryId, request.claim());
    }

    @PostMapping("/transactions")
    public TransactionPage transactions(TenantContext tenant, @PathVariable String sessionId, @PathVariable String queryId,
            @Valid @RequestBody Transactions request) {
        return queries.transactions(tenant.tenantId(), sessionId, queryId, request.claim(), request.afterRevision(), request.limit());
    }

    @PostMapping("/resources/read")
    public StoredResource resource(TenantContext tenant, @PathVariable String sessionId, @PathVariable String queryId,
            @Valid @RequestBody ResourceRead request) {
        return queries.resource(tenant.tenantId(), sessionId, queryId, request.claim(), request.resourceId());
    }

    @PostMapping("/model-config")
    public Map<String, Object> modelConfig(TenantContext tenant, @PathVariable String sessionId, @PathVariable String queryId,
            @Valid @RequestBody Claimed request) {
        var config = queries.modelConfig(tenant.tenantId(), sessionId, queryId, request.claim());
        return Map.of("digest", config.digest(), "config", config.wireValue());
    }

    @PostMapping("/resources/stage")
    public Map<String, Object> stage(TenantContext tenant, @PathVariable String sessionId, @PathVariable String queryId,
            @Valid @RequestBody Stage request) {
        queries.stage(tenant.tenantId(), sessionId, queryId, request.claim(), request.resource());
        return Map.of("resourceId", request.resource().resourceId());
    }

    @PostMapping("/input-ready")
    public Query publish(TenantContext tenant, @PathVariable String sessionId, @PathVariable String queryId,
            @Valid @RequestBody Publish request) {
        return queries.publishInput(tenant.tenantId(), sessionId, queryId, request.claim(), request.publication());
    }

    @PostMapping("/running")
    public Map<String, Object> running(TenantContext tenant, @PathVariable String sessionId, @PathVariable String queryId,
            @Valid @RequestBody Claimed request) {
        return Map.of("started", queries.start(tenant.tenantId(), sessionId, queryId, request.claim()));
    }

    @PostMapping("/result")
    public Query result(TenantContext tenant, @PathVariable String sessionId, @PathVariable String queryId,
            @Valid @RequestBody Result request) {
        return queries.snapshot(tenant.tenantId(), sessionId, queryId, request.claim(), request.update());
    }

    @PostMapping("/heartbeat")
    public Map<String, Object> heartbeat(TenantContext tenant, @PathVariable String sessionId, @PathVariable String queryId,
            @Valid @RequestBody Claimed request) {
        return Map.of("active", queries.active(tenant.tenantId(), sessionId, queryId, request.claim()));
    }
}
