package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalWorkspaceRecoveryGateway;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.jdbc.core.ConnectionCallback;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.time.Duration;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.List;
import java.util.Map;
import java.util.Objects;

// 【補足】このファイルの役割: 一時（ephemeral）外部ワークスペースの Runtime バインディング（Sandbox/Worker との接続）が
// 「最初の起動に失敗し、元の Sandbox インスタンスがすでに終了している」場合に、そのバインディングを安全に廃止（retire）する処理。
// 大きな流れ:
// 1) retire(): 信頼されたホストが TerminationVerifier で「元の Sandbox が Terminated」である証拠（TerminationProof）を取得
//    → ワークスペースを ACTIVE → DRAINING にし、バインディングを RELEASED にして、操作記録（WorkspaceOperations）に保存。
// 2) resume(): ホスト側で RETIRED の CAS が成功した後に呼ばれ、ワークスペースを DRAINING → ACTIVE に戻す。
// 3) inspect(): 同じ retirementId の結果があれば返す（冪等性のため、retire() も最初にこれを確認する）。
// 安全のため「何か 1 つでも証拠が欠ける／作業中のものが残る」と、すべて 409（external_workspace_retirement_blocked）で拒否する。
// 設定 external-terminal-retirement-enabled=true のときだけ有効（@ConditionalOnProperty）。
/** 首次启动失败且原实例已终止时的受控退役；保留 ACTIVE 会话，不迁移已使用过的运行时成员。 （初回起動に失敗し、元のインスタンスが終了済みのときの管理された廃止。ACTIVE のセッションは残し、すでに使われた Runtime のメンバーは移行しない。） */
@Component
@ConditionalOnProperty(prefix = "qwen.managed-agent.runtime-broker",
        name = "external-terminal-retirement-enabled", havingValue = "true")
public final class ExternalWorkspaceRetirementService {
    private static final WorkspaceOperations.Kind KIND = WorkspaceOperations.Kind.WORKSPACE_RETIREMENT;
    private final JdbcTemplate jdbc;
    private final TransactionTemplate transaction;
    private final JdbcRuntimeBindingRepository bindings;
    private final ExternalStorageRegistrationStore storage;
    private final ManagedWorkspaceRegistry registry;
    private final ExternalWorkspaceRecoveryGateway broker;
    private final ObjectMapper json;

    // 【補足】廃止要求。ID 類は BrokerValues.requireId で形式検証し、世代は正、期待バージョンは 0 以上でなければ例外。
    // expectedVersion はバインディングの楽観ロック用のバージョンで、読み取り時から変わっていれば拒否される。
    public record Request(String tenantId, String ownerUserId, String workspaceId, long workspaceGeneration,
            String bindingId, long runtimeGeneration, long expectedVersion, String retirementId) {
        public Request {
            for (String value : List.of(tenantId, ownerUserId, workspaceId, bindingId, retirementId)) {
                BrokerValues.requireId(value, "retirement identity");
            }
            if (workspaceGeneration <= 0 || runtimeGeneration <= 0 || expectedVersion < 0) {
                throw new IllegalArgumentException("Invalid retirement generation");
            }
        }
    }
    // 【補足】廃止対象を一意に特定する情報（どのワークスペース・世代・バインディング・プロバイダー上のどの実体か）。
    // Identity: 対象の識別情報、TerminationProof: Sandbox が終了済みであることの証拠、Receipt: 廃止結果。
    public record Identity(String tenantId, String workspaceId, long workspaceGeneration, String bindingId,
            long runtimeGeneration, String providerId, String provisionRequestId, String handleIdentity) { }
    public record TerminationProof(Identity identity, String sandboxId, String state, Instant observedAt,
            String auditId, String evidenceSha256) { }
    @FunctionalInterface
    public interface TerminationVerifier {
        // 【補足】呼び出し側（信頼されたホスト）が実装する関数型インターフェース（ラムダで渡せる）。
        /** 可信宿主须从原分配回执核对身份并重新 GET 同一实例；禁止采纳用户自报状态或创建/删除实例。 （信頼されたホストは元の割り当て受領記録で身元を照合し、同じインスタンスを改めて GET しなければならない。利用者の自己申告の状態を採用したり、インスタンスを作成・削除したりしてはならない。） */
        TerminationProof verify(Identity identity);
    }
    public record Receipt(String retirementId, Identity identity, String state, long fencedVersion,
            String proofDigest, String sandboxId, String auditId, Instant observedAt, String evidenceSha256,
            boolean resumed) { }
    // 【補足】操作記録の request_json に保存する内容（version は保存形式のバージョン）。
    private record Plan(int version, Request request, Identity identity) { }

    public ExternalWorkspaceRetirementService(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentTransactionManager") PlatformTransactionManager manager,
            RuntimeBindingRepository bindings, ExternalStorageRegistrationStore storage,
            ManagedWorkspaceRegistry registry,
            ExternalWorkspaceRecoveryGateway broker,
            @Qualifier("managedAgentObjectMapper") ObjectMapper json) {
        // 【補足】instanceof のパターンマッチ（Java 16+）。同じ DataSource を使う JDBC 実装でないと、
        // 同一トランザクション内でのロックが効かないため、起動時に拒否する。
        if (!(bindings instanceof JdbcRuntimeBindingRepository original) || !original.usesDataSource(jdbc.getDataSource())) {
            throw new IllegalArgumentException("Original native JDBC repositories are required");
        }
        this.jdbc = jdbc;
        this.transaction = new TransactionTemplate(manager);
        this.transaction.setTimeout(10);
        this.bindings = original;
        this.storage = storage;
        this.registry = registry;
        this.broker = broker;
        this.json = json;
    }

    public Receipt inspect(Request request) {
        requireOwner(request);
        var saved = operations(request).find(KIND, request.retirementId(), false);
        return saved == null ? null : receipt(request, saved);
    }

    // 【補足】廃止の本体。手順:
    // 1) 既に同じ retirementId の結果があればそれを返す（冪等）。
    // 2) トランザクション外で元のバインディングを読み、識別情報を作り、ホストに終了証拠を検証させる（外部呼び出しは
    //    ロックを持たずに行う）。
    // 3) トランザクション内でテナント単位のロック群を取り、再度結果の有無・ワークスペース状態・バインディングの
    //    バージョンと識別情報・証拠を検査する。
    // 4) requireIdle() でワークスペース内に未完了の作業が無いことを確認する。
    // 5) ワークスペースを DRAINING、バインディングを RELEASED にし、操作記録を作成して Receipt を返す。
    public Receipt retire(Request request, TerminationVerifier verifier) {
        Receipt prior = inspect(request);
        if (prior != null) {
            return prior;
        }
        RuntimeBindingRecord original = original(request);
        Identity identity = identity(request, original);
        TerminationProof proof = Objects.requireNonNull(verifier, "Trusted termination verifier").verify(identity);
        verifyProof(identity, proof);
        return transaction.execute(status -> {
            lock(request);
            var operations = operations(request);
            var saved = operations.find(KIND, request.retirementId(), true);
            if (saved != null) {
                return receipt(request, saved);
            }
            requireWorkspace(request, "ACTIVE");
            RuntimeBindingRecord current;
            try {
                current = jdbc.execute((ConnectionCallback<RuntimeBindingRecord>) connection ->
                        bindings.lockActiveForRetirement(connection, original));
            } catch (IllegalStateException unavailable) {
                // A concurrent re-provision between the pre-transaction read
                // and the lock refuses retirement like any other missing
                // evidence, not as an unmapped 500.
                // トランザクション前の読み取りからロック取得までの間に再プロビジョニングがあれば、
                // 他の証拠不足と同じく廃止を拒否する。対応付けのない 500 にはしない。
                throw blocked();
            }
            require(current.getVersion() == request.expectedVersion());
            requireOriginal(request, current);
            require(identity.equals(identity(request, current)));
            verifyProof(identity, proof);
            // placement、Workspace、Session/head 和 binding 的原生锁覆盖整个检查与提交，不留新准入空窗。
            // （placement、Workspace、Session/ヘッド、バインディングのネイティブロックが検査からコミットまで全体を覆い、
            // その隙に新しい受け入れが入り込む余地を残さない。）
            requireIdle(request);
            // The live provision/recovery lease on the binding itself is the
            // one refusal requireIdle does not cover; it must answer 409 like
            // the others, not surface as the repository's IllegalStateException.
            // バインディング自身に残る有効なプロビジョニング・復旧リースは、requireIdle だけでは検査しない
            // 唯一の拒否条件である。他の条件と同じく 409 を返し、リポジトリの IllegalStateException
            // をそのまま出さない。
            require(!current.hasLiveOperationAt(databaseNow()));
            require(jdbc.update("UPDATE ma_workspace SET state = 'DRAINING' WHERE tenant_id = ? AND workspace_id = ?"
                    + " AND workspace_generation = ? AND state = 'ACTIVE'", request.tenantId(), request.workspaceId(),
                    request.workspaceGeneration()) == 1);
            RuntimeBindingRecord released;
            try {
                released = jdbc.execute((ConnectionCallback<RuntimeBindingRecord>) connection ->
                        bindings.retireUnacquiredExternal(connection, current));
            } catch (IllegalStateException unavailable) {
                throw blocked();
            }
            String digest = proofDigest(request, proof);
            operations.create(KIND, request.retirementId(), WorkspaceOperations.values(
                    "state", "RELEASED", "binding_id", current.getBindingId(),
                    "runtime_generation", current.getGeneration(), "storage_id", current.getRequest().getStorageId(),
                    "request_json", encode(new Plan(1, request, identity)), "proof_json", encode(proof),
                    "proof_digest", digest, "fenced_version", released.getVersion(), "resumed", false));
            return receipt(request, operations.find(KIND, request.retirementId(), true));
        });
    }

    // 【補足】廃止後の再開。証拠ダイジェストが保存値と一致し、元のバインディングが RELEASED のまま（フェンス時のバージョン）で
    // あることを確認してから、ワークスペースを ACTIVE に戻す。既に再開済みなら何もせず結果を返す（冪等）。
    /** 宿主原 receipt 的 RETIRED CAS 成功后才调用；不重放旧 turn，也不创建下一代 Worker。 （ホスト側の元の受領記録で RETIRED への CAS が成功した後にだけ呼ぶ。古いターンは再実行せず、次世代の Worker も作らない。） */
    public Receipt resume(Request request, String proofDigest) {
        return transaction.execute(status -> {
            lock(request);
            var operations = operations(request);
            var saved = operations.find(KIND, request.retirementId(), true);
            require(saved != null);
            Receipt receipt = receipt(request, saved);
            require(receipt.proofDigest().equals(proofDigest));
            if (receipt.resumed()) {
                return receipt;
            }
            requireWorkspace(request, "DRAINING");
            RuntimeBindingRecord original = bindings.findById(request.bindingId());
            require(original != null && original.getState() == RuntimeBindingRecord.State.RELEASED
                    && original.getGeneration() == request.runtimeGeneration()
                    && original.getVersion() == receipt.fencedVersion());
            // A successor generation admitted after the retirement commit does
            // not block resume: the original binding is pinned to the fenced
            // version above, and this decision is about the workspace state
            // only, not about which generation currently serves it.
            // 廃止のコミットより後に受理された後継世代があっても再開を妨げない。元のバインディングはすでに
            // フェンスで保護したバージョンに固定され、ここでは現在どの世代が担当するかでなく Workspace
            // の状態だけを判断する。
            require(jdbc.update("UPDATE ma_workspace SET state = 'ACTIVE' WHERE tenant_id = ? AND workspace_id = ?"
                    + " AND workspace_generation = ? AND state = 'DRAINING'", request.tenantId(), request.workspaceId(),
                    request.workspaceGeneration()) == 1);
            operations.update(KIND, request.retirementId(), WorkspaceOperations.values("resumed", true));
            return receipt(request, operations.find(KIND, request.retirementId(), true));
        });
    }

    // 【補足】テナント単位のロック（移行受け入れ、ツール公開の保持、placement）を一定の順序で取り、
    // さらに要求者の権限行を FOR UPDATE で読んで OWNER であることを確認する。ロック順の固定はデッドロック防止のため【推測】。
    private void lock(Request request) {
        WorkspaceMigrationAdmission.lockTenant(jdbc, request.tenantId(), 10);
        ToolPublicationRetentionStore.lockTenant(jdbc, request.tenantId(), 10);
        JdbcWorkspaceLifecycleStore.lockPlacement(jdbc, request.tenantId(), 10);
        require(jdbc.queryForList("SELECT role FROM ma_workspace_access WHERE tenant_id = ? AND workspace_id = ?"
                + " AND actor_id = ? FOR UPDATE", String.class, request.tenantId(), request.workspaceId(),
                request.ownerUserId())
                .equals(List.of("OWNER")));
    }

    private void requireOwner(Request request) {
        require(registry.accessOf(request.tenantId(), request.ownerUserId(), request.workspaceId())
                == com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceAccess.OWNER);
    }

    private void requireWorkspace(Request request, String state) {
        require(jdbc.queryForList("SELECT state FROM ma_workspace WHERE tenant_id = ? AND workspace_id = ?"
                + " AND workspace_generation = ? AND storage_id = ? FOR UPDATE", String.class,
                request.tenantId(), request.workspaceId(), request.workspaceGeneration(), request.workspaceId())
                .equals(List.of(state)));
    }

    private RuntimeBindingRecord original(Request request) {
        RuntimeBindingRecord binding = bindings.findById(request.bindingId());
        requireOriginal(request, binding);
        require(binding.getVersion() == request.expectedVersion());
        return binding;
    }

    // 【補足】バインディングが「廃止してよい元のバインディング」かを検査する: 外部ワークスペース用・隔離区分 workspace・
    // テナント／ワークスペース／世代が一致・ドレイン要求なし・状態が PROVISIONING / RECOVERY_BLOCKED / READY のいずれか。
    // さらに broker 側の検証と、登録が一時ワークスペースであることも確認する（永続的な外部ストレージは対象外）。
    private void requireOriginal(Request request, RuntimeBindingRecord binding) {
        require(binding != null
                && WorkspaceExecutionProfile.isExternalWorkspaceRequest(
                        binding.getRequest()));
        var scope = binding.getRequest().getScope();
        require("workspace".equals(scope.getIsolationClass()) && request.tenantId().equals(scope.getTenantId())
                && request.workspaceId().equals(scope.getWorkspaceId())
                && Long.toString(request.workspaceGeneration()).equals(scope.getWorkspaceGeneration())
                && request.runtimeGeneration() == binding.getGeneration() && !binding.isDrainRequested()
                && (binding.getState() == RuntimeBindingRecord.State.PROVISIONING
                        || binding.getState() == RuntimeBindingRecord.State.RECOVERY_BLOCKED
                        || binding.getState() == RuntimeBindingRecord.State.READY));
        broker.validateExternalTerminalOriginal(binding);
        var registered = storage.find(request.tenantId(), request.workspaceId()).orElseThrow(ExternalWorkspaceRetirementService::blocked);
        require(registered.ephemeral() && request.tenantId().equals(registered.ephemeralTenantId()));
    }

    private Identity identity(Request request, RuntimeBindingRecord binding) {
        return new Identity(request.tenantId(), request.workspaceId(), request.workspaceGeneration(),
                request.bindingId(), request.runtimeGeneration(), (String) binding.getResourceHandle().getValue().get("providerId"),
                binding.getProvisionSeed().getProvisionRequestId(), (String) binding.getResourceHandle().getValue().get("identity"));
    }

    // 【補足】ワークスペースが「何も作業していない（アイドル）」ことを確かめる。すべて FOR UPDATE で読み、確認中に状態が変わらないようにする。
    // 確認項目: 他の有効なバインディングが無い／各セッションが許可された状態・ツールプロファイル・世代である／
    // ヘッドが安定状態／ジャーナルが確定済み／未完了のターン・未判定の承認・非終端の操作が無い／
    // 孤立したヘッドが無い／Runtime セッションやツール実行が残っていない／ストレージ所有者行が空か対象バインディング自身。
    private void requireIdle(Request request) {
        requireNoOtherBinding(request, request.bindingId());
        var members = jdbc.query("SELECT session_id, session_kind, status, tool_profile, workspace_generation,"
                + " workspace_storage_id FROM ma_session WHERE tenant_id = ? AND workspace_id = ? ORDER BY session_id FOR UPDATE",
                (row, index) -> com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows.read(row),
                request.tenantId(), request.workspaceId());
        for (var member : members) {
            require("PUBLIC".equals(member.get("session_kind"))
                    && List.of("ACTIVE", "CLOSED", "ARCHIVED", "DELETED").contains(member.get("status"))
                    && List.of("none", WorkspaceToolProfiles.FILES, WorkspaceToolProfiles.EXTERNAL_FILES,
                            WorkspaceToolProfiles.EXTERNAL_SHELL).contains(member.get("tool_profile"))
                    && member.get("workspace_generation") instanceof Number generation
                    && generation.longValue() == request.workspaceGeneration()
                    && request.workspaceId().equals(member.get("workspace_storage_id")));
            String session = (String) member.get("session_id");
            var heads = WorkspaceOperations.rows(jdbc, "SELECT phase, operation_id, recovery_status, state FROM ma_session_head"
                    + " WHERE tenant_id = ? AND session_id = ? FOR UPDATE", request.tenantId(), session);
            for (var head : heads) {
                // Settled heads keep their drain/lifecycle phase: close writes
                // DRAINING and lifecycle writes LIFECYCLE_ONLY, and neither is
                // ever reset to OPEN. A head naming an operation is unfinished
                // only while that operation is nonterminal, which the
                // operation fence below proves for the whole Session.
                // 確定したヘッドでも排出・ライフサイクルのフェーズは維持する。閉鎖は DRAINING、
                // ライフサイクルは LIFECYCLE_ONLY を書き、どちらも OPEN に戻らない。操作を指すヘッドは、
                // その操作が非終端の場合だけ未完了である。後続の操作フェンスが Session 全体についてこれを
                // 確認する。
                require(List.of("OPEN", "DRAINING", "LIFECYCLE_ONLY").contains(head.get("phase"))
                        && (head.get("recovery_status") == null || "READY".equals(head.get("recovery_status")))
                        && (head.get("state") == null || List.of("ACTIVE", "SEALED", "DELETED").contains(head.get("state"))));
            }
            try {
                JdbcWorkspaceLifecycleStore.requireIdleJournalForRetirement(jdbc, json, request.tenantId(), session);
            } catch (ManagedAgentException busy) {
                // An unsettled journal or an active Turn is idle evidence the
                // documented retirement refusal must answer, not a pass-through
                // of the journal store's own code.
                // 未確定のジャーナルや稼働中の Turn はアイドルでない証拠である。ジャーナルストア独自のコード
                // を流用せず、契約で定めた廃止の拒否として応答する。
                throw blocked();
            }
            empty("SELECT turn_id FROM ma_turn WHERE tenant_id = ? AND session_id = ?"
                    + " AND status NOT IN ('COMPLETED','FAILED','CANCELLED') LIMIT 1 FOR UPDATE", request.tenantId(), session);
            // A decided approval is a recorded decision: any continuation it
            // names can only run behind a nonterminal Turn or operation, and
            // both fences below already refuse those. Only an undecided
            // (requested) approval is unfinished work.
            // 判定済みの承認は決定を記録済みである。そこからの継続処理が実行可能なのは非終端の Turn
            // または操作がある場合だけで、どちらも後続のフェンスで拒否する。未完了作業に数えるのは未判定
            // （requested）の承認だけである。
            empty("SELECT record_id FROM ma_session_record WHERE tenant_id = ? AND session_id = ? AND record_kind = 'ACTION'"
                    + " AND (state IS NULL OR state NOT IN ('decided','expired','cancelled')) LIMIT 1 FOR UPDATE", request.tenantId(), session);
            // FAILED/CANCELLED operations deliberately retain BLOCKED delivery so
            // the relay never redispatches them. That delivery marker does not make
            // a terminal operation an unfinished effect; only nonterminal states
            // fence retirement of the lost Worker. The terminal set covers every
            // permanent outcome a session-scoped operation can reach: SUPERSEDED
            // (a rename supersedes its parked predecessors), READY
            // (TOOL_RESULT_PROJECTION / SESSION_WORKTREE success), SUCCEEDED
            // (CAPTURE_GC / SESSION_RESOURCE_GC), RETURNED (OBJECT_PUT), SUPPRESSED
            // (projection suppressed by session deletion) and REMOVED (worktree
            // cleanup). Unknown states stay fencing: a new nonterminal state must
            // block retirement, never silently pass it. Terminality is a property
            // of the operation kind, so the child relay's settled outcome tokens —
            // lowercase done/orphaned/unknown written by
            // JdbcChildResultRelayStore.classify — are exempted only for its own
            // kinds; its live states (creating, binding, watching, delivering,
            // close_debt) keep fencing.
            // CHANNEL_INGRESS also uses its own terminal outcome, admitted.
            // FAILED／CANCELLED の操作では、中継が再配送しないよう意図的に配送状態 BLOCKED を維持する。
            // この印で終端の操作が未完了の副作用になるわけではない。失われたワーカーの廃止を止めるのは
            // 非終端状態だけである。Session 単位の操作が到達できる恒久的な結果には、SUPERSEDED（名前変更が
            // 保留中の先行操作を置換）、READY（TOOL_RESULT_PROJECTION／SESSION_WORKTREE の成功）、
            // SUCCEEDED（CAPTURE_GC／SESSION_RESOURCE_GC）、RETURNED（OBJECT_PUT）、SUPPRESSED（Session
            // 削除による投影の抑止）、REMOVED（worktree の後処理）がある。未知の状態は引き続き廃止を止め、
            // 新しい非終端状態を黙って通さない。終端かどうかは操作種別で決まる。
            // JdbcChildResultRelayStore.classify が書く小文字の done／orphaned／unknown は子の中継に属する
            // 種別だけを対象外とし、進行中の creating／binding／watching／delivering／close_debt
            // は引き続き廃止を止める。CHANNEL_INGRESS も独自の終端結果 admitted を使う。
            empty("SELECT operation_id FROM ma_operation WHERE tenant_id = ? AND session_id = ?"
                    + " AND state NOT IN ('COMPLETED','FAILED','CANCELLED','SUPERSEDED',"
                    + "'READY','SUCCEEDED','RETURNED','SUPPRESSED','REMOVED')"
                    + " AND NOT (operation_kind IN ('CHILD_SESSION_START','CHILD_SESSION_CLOSE')"
                    + " AND state IN ('done','orphaned','unknown'))"
                    + " AND NOT (operation_kind = 'CHANNEL_INGRESS' AND state = 'admitted') LIMIT 1 FOR UPDATE",
                    request.tenantId(), session);
        }
        // 孤立 head 不能当作没有成员；常规 Hosted 写入在同一 placement guard 后串行提交。
        // （孤立したヘッドを「メンバーがいない」とみなしてはならない。通常の Hosted の書き込みは同じ placement ガードの後で直列にコミットされる。）
        empty("SELECT h.session_id FROM ma_session_head h LEFT JOIN ma_session s ON s.tenant_id = h.tenant_id"
                + " AND s.session_id = h.session_id AND s.workspace_id = h.workspace_id WHERE h.tenant_id = ?"
                + " AND h.workspace_id = ? AND s.session_id IS NULL LIMIT 1 FOR UPDATE", request.tenantId(), request.workspaceId());
        empty("SELECT r.binding_id FROM ma_runtime_session r JOIN ma_runtime_binding b ON b.binding_id = r.binding_id"
                + " WHERE b.tenant_id = ? AND b.workspace_id = ? AND r.session_state NOT IN ('RELEASED', 'FAILED')"
                + " LIMIT 1 FOR UPDATE", request.tenantId(), request.workspaceId());
        empty("SELECT r.binding_id FROM ma_tool_execution r JOIN ma_runtime_binding b ON b.binding_id = r.binding_id"
                + " WHERE b.tenant_id = ? AND b.workspace_id = ? AND r.execution_state NOT IN ('SETTLED', 'ABANDONED')"
                + " LIMIT 1 FOR UPDATE", request.tenantId(), request.workspaceId());
        var registered = storage.find(request.tenantId(), request.workspaceId()).orElseThrow(ExternalWorkspaceRetirementService::blocked);
        var owners = WorkspaceOperations.rows(jdbc, "SELECT holder_id, binding_id, runtime_generation, runtime_session_id,"
                + " maintenance_id, maintenance_generation FROM ma_storage_owner WHERE physical_id = ? FOR UPDATE",
                com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys.identity(registered.ownerKey()));
        require(owners.size() == 1);
        var owner = owners.getFirst();
        boolean emptyOwner = owner.get("holder_id") == null && owner.get("binding_id") == null
                && owner.get("runtime_generation") == null && owner.get("runtime_session_id") == null;
        boolean exactOwner = owner.get("holder_id") != null
                && request.bindingId().equals(owner.get("binding_id"))
                && owner.get("runtime_generation") instanceof Number generation
                && generation.longValue() == request.runtimeGeneration();
        require(owner.get("maintenance_id") == null && owner.get("maintenance_generation") == null
                && (emptyOwner || exactOwner));
    }

    private void requireNoOtherBinding(Request request, String allowed) {
        var active = jdbc.queryForList("SELECT binding_id FROM ma_runtime_binding WHERE tenant_id = ? AND workspace_id = ?"
                + " AND binding_state <> 'RELEASED' FOR UPDATE", String.class, request.tenantId(), request.workspaceId());
        require(active.stream().allMatch(id -> id.equals(allowed)));
    }
    // The full JDBC row mapping is unnecessary here; the operation columns are
    // exactly what the fenced binding row carries.
    // JDBC の行全体をマッピングする必要はない。操作の列は、フェンスで保護されたバインディング行に含ま
    // れるものと同じである。
    // 【注意: 実装との差異】このコメントは直下の databaseNow()（DB の現在時刻をマイクロ秒精度で取得する）とは内容が合わず、
    // retire() 内の current.hasLiveOperationAt(databaseNow()) の判断理由を述べたものと思われる【推測】。
    // 【補足】リースの期限判定はアプリサーバーの時計ではなく DB の時計で行う。
    private Instant databaseNow() {
        return jdbc.queryForObject(
                "SELECT UNIX_TIMESTAMP(), EXTRACT(MICROSECOND FROM CURRENT_TIMESTAMP(6))",
                (row, index) -> Instant.ofEpochSecond(row.getLong(1),
                        row.getLong(2) * 1000).truncatedTo(ChronoUnit.MICROS));
    }
    private void empty(String sql, Object... parameters) { require(WorkspaceOperations.rows(jdbc, sql, parameters).isEmpty()); }
    private WorkspaceOperations operations(Request request) { return new WorkspaceOperations(jdbc, request.tenantId()); }
    // 【補足】終了証拠の検証: 識別情報が一致し、状態が "Terminated"、観測時刻が未来すぎず（+5 秒まで）2 分以内、
    // sandboxId / auditId が安全な文字種、evidenceSha256 が 64 桁の 16 進数であること。
    private void verifyProof(Identity identity, TerminationProof proof) {
        require(proof != null && identity.equals(proof.identity()) && "Terminated".equals(proof.state())
                && proof.observedAt() != null && !proof.observedAt().isAfter(Instant.now().plusSeconds(5))
                && Duration.between(proof.observedAt(), Instant.now()).compareTo(Duration.ofMinutes(2)) <= 0
                && proof.sandboxId() != null && proof.sandboxId().matches("[A-Za-z0-9._-]{1,128}")
                && proof.auditId() != null && proof.auditId().matches("[A-Za-z0-9._-]{1,128}")
                && proof.evidenceSha256() != null && proof.evidenceSha256().matches("[0-9a-f]{64}"));
    }
    // 【補足】保存済みの操作記録から Receipt を復元する。保存された要求・証拠・ダイジェストが今回の要求と一致することも検証し、
    // 同じ retirementId を別内容の要求に使い回すことを防ぐ。
    private Receipt receipt(Request request, Map<String, Object> saved) {
        Plan plan = decode((String) saved.get("request_json"), Plan.class);
        TerminationProof proof = decode((String) saved.get("proof_json"), TerminationProof.class);
        require(plan.version() == 1 && request.equals(plan.request()) && "RELEASED".equals(saved.get("state"))
                && plan.identity().equals(proof.identity()) && "Terminated".equals(proof.state())
                && proofDigest(request, proof).equals(saved.get("proof_digest")));
        return new Receipt(request.retirementId(), plan.identity(), "RELEASED", ((Number) saved.get("fenced_version")).longValue(),
                (String) saved.get("proof_digest"), proof.sandboxId(), proof.auditId(), proof.observedAt(), proof.evidenceSha256(),
                Boolean.TRUE.equals(saved.get("resumed")));
    }
    // 【補足】要求と証拠の全項目からハッシュ（ダイジェスト）を作る。resume() で同じ証拠かどうかの照合に使う。
    private static String proofDigest(Request request, TerminationProof proof) {
        Identity id = proof.identity();
        return WorkspaceOperations.hash("external-unacquired-retirement/1", request.retirementId(), request.ownerUserId(),
                id.tenantId(), id.workspaceId(), Long.toString(id.workspaceGeneration()), id.bindingId(),
                Long.toString(id.runtimeGeneration()), id.providerId(), id.provisionRequestId(), id.handleIdentity(),
                proof.sandboxId(), proof.state(), proof.observedAt().toString(), proof.auditId(), proof.evidenceSha256());
    }
    private String encode(Object value) {
        try {
            return json.writeValueAsString(value);
        } catch (java.io.IOException error) {
            throw new IllegalStateException("Retirement evidence cannot be encoded", error);
        }
    }
    private <T> T decode(String value, Class<T> type) {
        try {
            return json.readValue(value, type);
        } catch (java.io.IOException | IllegalArgumentException error) {
            throw blocked();
        }
    }
    // 【補足】条件が偽なら 409（blocked）を投げる小さなヘルパー。このクラスの検査はすべてこれを通る。
    private static void require(boolean value) {
        if (!value) {
            throw blocked();
        }
    }
    private static RuntimeBrokerException blocked() {
        return new RuntimeBrokerException(409, "external_workspace_retirement_blocked",
                "Original Workspace termination or complete idle evidence is unavailable", false);
    }
}
