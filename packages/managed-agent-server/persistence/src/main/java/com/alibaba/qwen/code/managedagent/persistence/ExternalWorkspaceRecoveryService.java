package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceAccess;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalWorkspaceRecoveryGateway;
import com.fasterxml.jackson.annotation.JsonIgnore;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Component;

import javax.sql.DataSource;

import java.net.URI;
import java.sql.SQLException;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletionStage;

// 【補足】このファイルの役割: 外部ワークスペースに結び付いた実行環境（Runtime バインディング＝ Sandbox/Worker との接続）が
// 壊れたとき、元の Sandbox を使い続ける形で復旧するための 3 段階の窓口。
// 1) listCandidates(): 復旧候補のバインディング一覧（復旧可能かどうかの eligible 付き）を返す。
// 2) requireSnapshot(): 選んだバインディングの復旧用スナップショット（プロバイダーへの要求・元のエンドポイント）を作る。
// 3) recoverSnapshot(): ホストが同じ Sandbox を確認した後に、runtime-broker（ExternalWorkspaceRecoveryGateway）で復旧を実行する。
// 設定 qwen.managed-agent.runtime-broker.external-recovery-enabled=true のときだけ Bean が作られる（@ConditionalOnProperty）。
// どの段階でもワークスペース所有者（OWNER）であることを毎回確認し、状態が変わっていれば 409 で止める。
/** 可信宿主的原 Worker 恢复边界；不是用户 HTTP API，也不支持从 sandbox 反推丢失的数据库。 （信頼されたホストが元の Worker を復旧するための境界。利用者向け HTTP API ではなく、Sandbox 側から失われた DB を逆算して復元することにも対応しない。） */
@Component
@ConditionalOnProperty(prefix = "qwen.managed-agent.runtime-broker",
        name = "external-recovery-enabled", havingValue = "true")
public final class ExternalWorkspaceRecoveryService {
    private final com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry workspaces;
    private final RuntimeBindingRepository bindings;
    private final ToolExecutionRepository executions;
    private final ExternalWorkspaceRecoveryGateway broker;

    public ExternalWorkspaceRecoveryService(
            com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry workspaces,
            RuntimeBindingRepository bindings, ToolExecutionRepository executions,
            ExternalWorkspaceRecoveryGateway broker,
            @Qualifier("managedAgentDataSource") DataSource dataSource) {
        this.workspaces = workspaces;
        this.bindings = bindings;
        this.executions = executions;
        this.broker = broker;
        // 原生 schema 初始化已验证整个 catalog；此入口额外拒绝易失 H2 恢复源。
        // （ネイティブのスキーマ初期化でカタログ全体は検証済み。この入口ではさらに、揮発性の H2 を復旧元として拒否する。）
        // 【補足】H2 はテスト等で使うメモリ DB で、再起動で消える。復旧の根拠（証拠）には永続的な MySQL/MariaDB が必須。
        try (var connection = dataSource.getConnection()) {
            String product = connection.getMetaData().getDatabaseProductName();
            if (!"MySQL".equals(product) && !"MariaDB".equals(product)) {
                throw new IllegalStateException("External recovery requires the durable native MySQL catalog");
            }
        } catch (SQLException failure) {
            throw new IllegalStateException("Native recovery catalog is unavailable", failure);
        }
    }

    /** 每页包含该 Workspace 的所有原绑定，游标取最后一行 bindingId，不能把 eligible=false 当空页。 （各ページにはその Workspace の元のバインディングがすべて含まれる。カーソルは最終行の bindingId を使う。eligible=false の行しか無くても空ページとみなしてはならない。） */
    public List<Candidate> listCandidates(String tenantId, String ownerUserId, String workspaceId,
            String afterBindingId, int limit) {
        requireOwner(tenantId, ownerUserId, workspaceId);
        return bindings.findByStorage(tenantId, workspaceId, afterBindingId, limit).stream()
                .map(binding -> candidate(binding, tenantId, workspaceId)).toList();
    }

    // 【補足】expectedGeneration / expectedVersion は楽観ロック用の値。一覧取得時から変わっていれば 409（blocked）。
    // プロバイダー要求の取得後にもう一度所有者とバージョンを確認し、その間の権限剥奪や同時変更を検出する。
    /** 只读。凭据只留在可信 Java 层；没有原 lease 或任何证据未决都不生成快照。 （読み取り専用。認証情報は信頼された Java 層にだけ留める。元のリース（lease）が無い、または証拠のどれかが未確定ならスナップショットは作らない。） */
    public Snapshot requireSnapshot(String tenantId, String ownerUserId, String workspaceId,
            String bindingId, long expectedGeneration, long expectedVersion) {
        requireOwner(tenantId, ownerUserId, workspaceId);
        RuntimeBindingRecord binding = bindings.findById(bindingId);
        if (binding == null || binding.getGeneration() != expectedGeneration
                || binding.getVersion() != expectedVersion || !eligible(binding, tenantId, workspaceId)) {
            throw blocked();
        }
        Map<String, Object> request = broker.externalRecoveryProviderRequest(binding);
        // boot 校验期间也可能撤权或发生并发变更，返回前再核一次；仍不代替稍后的 CAS。
        // （boot 検証中にも権限の取り消しや同時変更が起こり得るので、返す前にもう一度確認する。ただし後段の CAS（比較して交換）の代わりにはならない。）
        requireOwner(tenantId, ownerUserId, workspaceId);
        RuntimeBindingRecord current = bindings.findById(bindingId);
        if (current == null || current.getVersion() != expectedVersion
                || current.getGeneration() != expectedGeneration) {
            throw blocked();
        }
        return new Snapshot(tenantId, ownerUserId, workspaceId, bindingId,
                expectedGeneration, expectedVersion, request, binding.getLease().getEndpoint());
    }

    // 【補足】渡されたスナップショットを作り直した最新のスナップショットと比較し、エンドポイントや要求が変わっていれば拒否する。
    // 復旧そのものは非同期（CompletionStage＝ Java の CompletableFuture 系）で、完了後に再度所有者を確認して候補情報を返す。
    /** 仅在宿主完成同一 sandbox 的只读 attestation 和原 endpoint relay 恢复后调用。 （ホストが同じ Sandbox の読み取り専用の証明（attestation）と、元のエンドポイントへの中継（relay）の復旧を終えた後にだけ呼ぶ。） */
    public CompletionStage<Candidate> recoverSnapshot(String tenantId, String ownerUserId,
            String workspaceId, Snapshot snapshot) {
        requireOwner(tenantId, ownerUserId, workspaceId);
        if (snapshot == null || !tenantId.equals(snapshot.tenantId)
                || !ownerUserId.equals(snapshot.ownerUserId) || !workspaceId.equals(snapshot.workspaceId)) {
            throw blocked();
        }
        Snapshot current = requireSnapshot(tenantId, ownerUserId, workspaceId,
                snapshot.bindingId(), snapshot.generation(), snapshot.version());
        if (!current.originalEndpoint().equals(snapshot.originalEndpoint())
                || !current.providerRequest().equals(snapshot.providerRequest())) {
            throw blocked();
        }
        return broker.recoverExternalWorkspaceBinding(snapshot.bindingId(),
                snapshot.generation(), snapshot.version())
                .thenApply(binding -> {
                    requireOwner(tenantId, ownerUserId, workspaceId);
                    // native 完成时已释放 claim；读取释放后的版本，避免把旧快照的 live claim 当阻断。
                    // （ネイティブ処理の完了時点で claim（占有）は解放済み。解放後のバージョンを読み直し、古いスナップショットの
                    // 生きている claim を阻害要因と誤認しないようにする。）
                    RuntimeBindingRecord latest = bindings.findById(snapshot.bindingId());
                    if (latest == null || latest.getGeneration() != snapshot.generation()) {
                        throw blocked();
                    }
                    return candidate(latest, tenantId, workspaceId);
                });
    }

    private void requireOwner(String tenantId, String ownerUserId, String workspaceId) {
        if (workspaces.accessOf(tenantId, ownerUserId, workspaceId) != WorkspaceAccess.OWNER) {
            throw new RuntimeBrokerException(403, "external_workspace_recovery_forbidden",
                    "Workspace owner authorization is required", false);
        }
    }

    private Candidate candidate(RuntimeBindingRecord binding, String tenantId, String workspaceId) {
        return new Candidate(binding.getBindingId(), binding.getGeneration(), binding.getVersion(),
                binding.getState().name(), eligible(binding, tenantId, workspaceId));
    }

    // 【補足】バインディングが復旧対象として適格かを判定する。次のすべてを満たす必要がある:
    // テナント・ワークスペースが一致する外部ワークスペース要求で、隔離区分が workspace、状態が READY か RECOVERY_BLOCKED、
    // ドレイン要求なし、リースとプロビジョン情報が整合、リソースハンドルあり、他の操作のリースが期限切れ、
    // ストレージが隔離（fence）されていない、実行中のツール実行が無い、そしてワークスペース世代が現行であること。
    private boolean eligible(RuntimeBindingRecord binding, String tenantId, String workspaceId) {
        var request = binding.getRequest();
        var scope = request.getScope();
        if (!tenantId.equals(scope.getTenantId()) || !workspaceId.equals(scope.getWorkspaceId())
                || !WorkspaceExecutionProfile.isExternalWorkspaceRequest(request)
                || !"workspace".equals(scope.getIsolationClass())
                || (binding.getState() != RuntimeBindingRecord.State.READY
                        && binding.getState() != RuntimeBindingRecord.State.RECOVERY_BLOCKED)
                || binding.isDrainRequested() || binding.getLease() == null
                || binding.getProvisionSeed() == null || !binding.getProvisionSeed().matches(binding.getLease())
                || binding.getResourceHandle() == null
                || (binding.getOperationOwner() != null && (binding.getOperationLeaseUntil() == null
                        || binding.getOperationLeaseUntil().isAfter(Instant.now())))
                || bindings.isStorageFenced(tenantId, request.getStorageId(), null)
                || executions.hasActiveByBinding(binding.getBindingId(), binding.getGeneration())) {
            return false;
        }
        try {
            return workspaces.bindingCurrent(tenantId, workspaceId,
                    Long.parseLong(scope.getWorkspaceGeneration()), request.getStorageId());
        } catch (NumberFormatException invalid) {
            return false;
        }
    }

    private static RuntimeBrokerException blocked() {
        return new RuntimeBrokerException(409, "external_workspace_recovery_blocked",
                "Original durable Workspace recovery evidence is missing, stale or unsettled", false);
    }

    public record Candidate(String bindingId, long generation, long version, String state, boolean eligible) { }

    // 【補足】@JsonIgnore を付けた項目は JSON 応答に含まれない。秘密情報の漏えいを防ぐため toString も伏せ字にしている。
    /** 不可自行构造；Jackson 不导出原始 boot token，toString 也不输出任何恢复凭据。 （外部から生成できない。Jackson（JSON 変換）は生の boot トークンを出力せず、toString も復旧用の認証情報を一切出さない。） */
    public static final class Snapshot {
        private final String tenantId;
        private final String ownerUserId;
        private final String workspaceId;
        private final String bindingId;
        private final long generation;
        private final long version;
        @JsonIgnore private final Map<String, Object> providerRequest;
        @JsonIgnore private final URI originalEndpoint;

        private Snapshot(String tenantId, String ownerUserId, String workspaceId, String bindingId,
                long generation, long version, Map<String, Object> providerRequest, URI originalEndpoint) {
            this.tenantId = tenantId;
            this.ownerUserId = ownerUserId;
            this.workspaceId = workspaceId;
            this.bindingId = bindingId;
            this.generation = generation;
            this.version = version;
            this.providerRequest = providerRequest;
            this.originalEndpoint = originalEndpoint;
        }

        public String bindingId() { return bindingId; }
        public long generation() { return generation; }
        public long version() { return version; }
        @JsonIgnore public Map<String, Object> providerRequest() { return providerRequest; }
        @JsonIgnore public URI originalEndpoint() { return originalEndpoint; }
        @Override public String toString() { return "ExternalWorkspaceRecoverySnapshot[redacted]"; }
    }
}
