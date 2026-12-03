package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedConfigInstall;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.StoredResource;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionQueryStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessRules;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceLifecycleStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.fasterxml.jackson.databind.JsonNode;
import org.springframework.jdbc.core.JdbcTemplate;

import java.io.IOException;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.function.Function;

// 【補足】このファイルの役割: Session ジャーナルへの書き込み前に行う「認可（authorization）」処理をまとめたクラス。
// JdbcManagedSessionStore が生成し、authorizeLifecycle / authorizeOrdinary / approvalSelection を委譲する
// （HTTP 入口は server の ManagedSessionStoreController）。JournalCommit からも authorizeNewLifecycleDispatch が呼ばれる。
// 用語:
//   - ライフサイクル（lifecycle）操作: Session の CLOSE / ARCHIVE / DELETE など、Session 全体の状態を変える操作。
//     ma_operation の操作 ID（RuntimeLifecycleAuthority）を権限証明として持つ。
//   - 通常（ordinary）操作: ターン実行中のツール結果記録など、日常的な書き込み。
//   - ライター（writer）: Session ジャーナルへ書き込める唯一の実行主体。writerId + 世代 + トークンで識別し、
//     古い世代のライターからの書き込みを拒否する（フェンシング fencing）。
// 【補足】ロックは「（ライフサイクル経路のみ）配置 → テナント → Session ルート → ヘッド」の順で取る。
// 他の書き込み経路と「ルート → ヘッド」の順序を揃えることで、デッドロックを避けている。
final class JournalLifecycleAuthorization {
    private final JournalFencing fencing;
    private final JournalStoreRows storeRows;
    private final HarnessRules harnessRules;
    private final JdbcTemplate jdbc;
    private final JdbcManagedExtensionRecordStore extensionRecords;
    private final JdbcWorkspaceExecutionStore lifecycleExecution;
    private final SessionQueryStore lifecycleSessions;

    JournalLifecycleAuthorization(JournalFencing fencing,
            JournalStoreRows storeRows,
            HarnessRules harnessRules,
            JdbcTemplate jdbc,
            JdbcManagedExtensionRecordStore extensionRecords,
            JdbcWorkspaceExecutionStore lifecycleExecution,
            SessionQueryStore lifecycleSessions) {
        this.fencing = fencing;
        this.storeRows = storeRows;
        this.harnessRules = harnessRules;
        this.jdbc = jdbc;
        this.extensionRecords = extensionRecords;
        this.lifecycleExecution = lifecycleExecution;
        this.lifecycleSessions = lifecycleSessions;
    }

    void authorizeLifecycle(String tenantId, String sessionId, String writerToken,
            ManagedSessionStoreModels.AuthorizeLifecycleRequest request,
            RuntimeLifecycleAuthority authority) {
        // 【補足】ライフサイクル操作の認可。手順:
        //   1. スコープ・資格情報を検証し、配置ロックとテナントの公開ロックを（時間制限付きで）取得する。
        //   2. Session ルート行を確保し、配置（どのワーカーで動いているか）とライターの一致を確認する。
        //   3. ma_session 行を FOR UPDATE でロックし、操作 ID（authority）がこの Session の処理権を持つか確認する。
        //   4. request.kind 指定あり → ma_operation の操作種別と一致するか確認。
        //      指定なし → Session ヘッドが DRAINING（停止に向けた排出中）でなければ拒否（フックが未確定）。
        //   5. ヘッド行をロックし、ライターの世代・トークンが現在のものか確認する。
        //      kind なしの場合は ACTIVE/SEALED 状態に限り、トークンハッシュを定数時間比較（secureEquals）する。
        JournalStoreRows.validateScope(tenantId, request.workspaceId(), sessionId);
        fencing.requireCredential(tenantId, request.workspaceId(), sessionId,
                writerToken);
        JournalFencing.lockBounded(() -> JdbcWorkspaceLifecycleStore.lockPlacement(jdbc, tenantId,
                JournalFencing.GUARD_ACQUIRE_TIMEOUT_SECONDS));
        JournalFencing.lockBounded(() -> ToolPublicationRetentionStore.lockTenant(jdbc, tenantId,
                JournalFencing.GUARD_ACQUIRE_TIMEOUT_SECONDS));
        storeRows.ensureSessionRoot(tenantId, sessionId);
        fencing.requirePlacement(tenantId, request.workspaceId(), sessionId, writerToken, request.writerId(), false);
        jdbc.queryForList(
                "SELECT session_id FROM ma_session WHERE tenant_id = ? AND session_id = ? FOR"
                    + " UPDATE",
                tenantId,
                sessionId);
        JdbcWorkspaceLifecycleStore.requireClaim(jdbc, tenantId, sessionId, authority, true);
        if (request.kind() != null) {
            String kind =
                    jdbc.queryForObject(
                            "SELECT operation_kind FROM ma_operation WHERE tenant_id = ?"
                                    + " AND session_id = ? AND operation_id = ?",
                            String.class,
                            tenantId,
                            sessionId,
                            authority.operationId());
            if (!kind.toLowerCase(Locale.ROOT).equals(request.kind())) {
                throw WorkspaceLifecycleStore.blocked("workspace_lifecycle_operation_conflict");
            }
        } else if (!"DRAINING"
                .equals(
                        jdbc.queryForObject(
                                "SELECT phase FROM ma_session_head WHERE tenant_id = ? AND"
                                    + " harness_session_id = ?",
                                String.class,
                                tenantId,
                                sessionId))) {
            throw WorkspaceLifecycleStore.blocked("workspace_lifecycle_hooks_unsettled");
        }
        JournalStoreRows.HeadRow head = storeRows.requireHeadForUpdate(tenantId, sessionId);
        storeRows.requireHeadScope(head, tenantId, request.workspaceId(), sessionId);
        if (request.kind() != null) {
            fencing.requireWriter(head, request.writerId(), request.writerGeneration(), writerToken, storeRows.databaseNow(), true);
        } else if (!List.of("ACTIVE", "SEALED").contains(head.state())
                || request.writerGeneration() != head.writerGeneration()
                || !request.writerId().equals(head.writerId())
                || !JournalFencing.secureEquals(JournalFencing.tokenHash(writerToken), head.leaseTokenHash())) {
            throw JournalFencing.writerConflict();
        }
    }

    void authorizeOrdinary(String tenantId, String sessionId, String writerToken,
            ManagedSessionStoreModels.AuthorizeLifecycleRequest request) {
        JournalStoreRows.validateScope(tenantId, request.workspaceId(), sessionId);
        fencing.requireCredential(tenantId, request.workspaceId(), sessionId,
                writerToken);
        // Ordinary authorisation fences per Session (drain + head): the
        // tenant-wide guard rows stay with lifecycle/publication paths, or
        // any long holder of them wedges unrelated Sessions (#13800). The
        // Session root is locked before the drain admission reads the head
        // row, keeping the root-then-head order of every other writer.
        // 通常の認可では、ドレインとヘッド行で Session ごとに書き込み可否を確認する。
        // テナント全体のガード行を取るのはライフサイクルと公開の経路に限る。通常処理でも取ると、
        // 長時間保持された行が無関係な Session まで待たせる（#13800）。ドレインの受け入れ判定がヘッド行
        // を読む前に Session ルートをロックし、他のすべての書き込み経路と同じ順序を守る。
        ToolPublicationRetentionStore.lockSessionRoot(jdbc, tenantId, sessionId);
        fencing.requirePlacement(tenantId, request.workspaceId(), sessionId, writerToken, request.writerId(), false);
        // 【補足】旧方式の Close（legacy-close）が進行中の場合だけ、通常受け入れ判定（ドレイン中なら拒否）を免除する。
        if (!"legacy-close".equals(request.kind()) || !JdbcWorkspaceLifecycleStore.legacyClose(jdbc, tenantId, sessionId)) {
            fencing.requireOrdinaryAdmission(tenantId, sessionId);
        }
        // 【補足】設定インストールの扱い:
        //   - kind が "configuration:<操作UUID>" の場合: 未決着の設定操作があっても、それを始めた本人の操作
        //     （パッケージ設定で operationId が一致）だけは続行を許す。それ以外は 409。
        //   - それ以外の通常操作: 未決着の設定操作があれば 409（ManagedConfigStore.requireOpen）。
        // 【注意】Java の演算子優先順位で && が || より先に結合するので、条件は
        //   「UUID でない」 または （「未決着あり」 かつ 「本人の操作ではない」） と読む。
        if (request.kind() != null && request.kind().startsWith("configuration:")) {
            String operation = request.kind().substring("configuration:".length());
            JsonNode current = ManagedMcpSettings.find(jdbc, tenantId, sessionId);
            if (!ManagedConfigInstall.uuid(operation) || ManagedConfigStore.blocked(jdbc, tenantId, sessionId)
                    && (!ManagedConfigInstall.isPackageConfig(current) || !operation.equals(current.path("operationId").asText()))) {
                throw JournalStoreRows.conflict("session_config_recovery_required", "Only the original configuration operation may continue.");
            }
        } else {
            ManagedConfigStore.requireOpen(jdbc, tenantId, sessionId);
        }
        JournalStoreRows.HeadRow head = storeRows.requireHeadForUpdate(tenantId, sessionId);
        storeRows.requireHeadScope(head, tenantId, request.workspaceId(), sessionId);
        fencing.requireWriter(head, request.writerId(), request.writerGeneration(), writerToken, storeRows.databaseNow(), true);
    }

    // 【補足】ランタイムがツール実行の承認モード（approval mode）と権限ルールを問い合わせるための処理。
    // 通常認可を通したうえで ma_session 行を読み、{mode, revision, permissionRules?} を返す。
    // 承認選択の対象外の Session（ワークスペースなし、エージェント定義と ID の組み合わせが不正、
    // ツールプロファイルが承認選択に対応しない等）では null を返す（= 承認選択を使わない）。
    // revision は JavaScript の安全な整数範囲（2^53-1）内であることも確認する。
    Map<String, Object> approvalSelection(String tenantId, String sessionId, String writerToken,
            ManagedSessionStoreModels.AuthorizeLifecycleRequest request) {
        if (request.kind() != null) {
            throw JournalStoreRows.invalid("Approval queries do not accept lifecycle authority.");
        }
        authorizeOrdinary(tenantId, sessionId, writerToken, request);
        var rows = jdbc.queryForList("SELECT agent_id, agent_definition_digest, tool_profile, workspace_id,"
                + " parent_session_id, public_child_agents_version, approval_mode, selected_approval_mode, approval_revision, permission_rules_json FROM ma_session"
                + " WHERE tenant_id=? AND session_id=? FOR UPDATE", tenantId, sessionId);
        if (rows.size() != 1) {
            throw JournalStoreRows.conflict("managed_session_scope_conflict", "The Managed Session is missing.");
        }
        var row = rows.getFirst();
        String profile = (String) row.get("tool_profile");
        int publicChildAgentsVersion = ((Number) row.get("public_child_agents_version")).intValue();
        if (row.get("workspace_id") == null
                || ("qwen-code".equals(row.get("agent_id"))
                        ? row.get("agent_definition_digest") != null : row.get("agent_definition_digest") == null)
                || !(WorkspaceToolProfiles.isExternal(profile)
                        ? "qwen-code".equals(row.get("agent_id")) && row.get("agent_definition_digest") == null
                                && row.get("parent_session_id") == null
                                && (publicChildAgentsVersion == 0 || publicChildAgentsVersion == 1)
                        : WorkspaceToolProfiles.FILES.equals(profile)
                        || WorkspaceToolProfiles.FILES_V3.equals(profile)
                        || WorkspaceToolProfiles.FILES_V4.equals(profile)
                        || WorkspaceToolProfiles.isPublicShell(profile))) {
            return null;
        }
        String mode = (String) row.get("selected_approval_mode");
        if (mode == null) {
            mode = (String) row.get("approval_mode");
        }
        long revision = ((Number) row.get("approval_revision")).longValue();
        if (!WorkspaceToolProfiles.supportsApprovalMode(mode)
                || revision < 0 || revision > 9_007_199_254_740_991L) {
            throw JournalStoreRows.conflict("approval_selection_conflict", "The approval selection is invalid.");
        }
        Map<String, Object> result = new LinkedHashMap<>(Map.of("mode", mode, "revision", revision));
        if (row.get("permission_rules_json") != null) {
            try {
                var rules = harnessRules.nonEmptyPermissionRules(harnessRules.permissionRules(
                        JournalStoreRows.JSON.readValue((String) row.get("permission_rules_json"), Map.class)));
                if (rules != null) {
                    result.put("permissionRules", rules);
                }
            } catch (IOException | IllegalArgumentException invalid) {
                throw JournalStoreRows.conflict("approval_selection_conflict", "The permission rules are invalid.");
            }
        }
        return result;
    }

    void authorizeNewLifecycleDispatch(String tenantId, String sessionId,
            RuntimeLifecycleAuthority authority,
            byte[] recordBytes, Function<String, StoredResource> reader) {
        // 【補足】JournalCommit のコミット処理から呼ばれる。コミットするレコードに「新しいライフサイクル処理の
        // 開始（dispatch）」が含まれる場合に限り、ワークスペース実行ストア側でもその操作が認可されているかを確認する。
        // v2 = 操作がライフサイクルプロトコル v2 で記録されているか。resourcePhase = v2 でリソース処理段階の処理権を持つか。
        // ランタイムブローカーの 409 拒否は Managed Agent 側の 409 例外に変換し、workspace_unavailable は
        // 「認可が取り消された」として扱う。
        boolean v2 = authority != null && jdbc.queryForObject(
                                        "SELECT lifecycle_protocol_version FROM ma_operation WHERE"
                                            + " operation_kind IN ('CLOSE', 'ARCHIVE', 'DELETE')"
                                            + " AND tenant_id = ? AND session_id = ? AND"
                                            + " operation_id = ?", Integer.class,
                tenantId, sessionId, authority.operationId()) == 2;
        boolean resourcePhase = v2 && JdbcWorkspaceLifecycleStore.resourceClaim(jdbc, tenantId, sessionId, authority);
        if (authority != null && extensionRecords.hasNewLifecycleDispatch(tenantId, sessionId, recordBytes,
                reader, v2, resourcePhase)) {
            if (lifecycleExecution == null || lifecycleSessions == null) {
                throw WorkspaceLifecycleStore.blocked("workspace_lifecycle_protocol_unavailable");
            }
            try {
                lifecycleExecution.authorizeLifecycle(lifecycleSessions.requireSession(tenantId, sessionId), authority);
            } catch (RuntimeBrokerException refusal) {
                if (refusal.getStatusCode() == 409 && "workspace_unavailable".equals(refusal.getCode())) {
                    throw WorkspaceLifecycleStore.blocked(
                            "workspace_lifecycle_authorization_revoked");
                }
                if (refusal.getStatusCode() == 409) {
                    throw new ManagedAgentException(409, refusal.getCode(), refusal.getMessage());
                }
                throw refusal;
            }
        }
    }
}
