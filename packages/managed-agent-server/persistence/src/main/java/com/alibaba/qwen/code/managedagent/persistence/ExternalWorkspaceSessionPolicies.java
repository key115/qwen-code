package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;

import java.util.Set;

/**
 * External-Workspace admission eligibility, split out of the session policy
 * aggregates along the external-workspace seam. Pure delegation: the predicates
 * and their order are the ones the admission paths enforced inline.
 *
 * 外部 Workspace の受け入れ条件を、Session ポリシー群から外部 Workspace の処理境界で切り出した。
 * 委譲するだけで、判定条件とその順序は受け入れ経路に直接書かれていたものと同じである。
 */
final class ExternalWorkspaceSessionPolicies {
    private ExternalWorkspaceSessionPolicies() {
    }

    /**
     * Admission-side eligibility read, per profile. Shell answers on its own
     * flag and its own negotiation, so an operator that qualified files never
     * gains Shell through this path. The registry predicate throws so execution
     * paths fail closed; on admission an unreadable or drifted registration is a
     * permanent record defect, so the caller answers its own 409 instead of the
     * registry's retryable 503.
     *
     * プロファイル別の受け入れ条件の読み取り。Shell は固有のフラグとネゴシエーションに従い、
     * ファイル用の条件を満たしただけで Shell を許可しない。レジストリの判定は例外を出すので実行経路
     * は安全側に拒否する。受け入れ時に登録が読めないか不整合なら恒久的な記録の不備とみなし、
     * レジストリの再試行可能な 503 でなく呼び出し元独自の 409 を返す。
     */
    static boolean externalProfileAllowedOrRefuse(JdbcManagedWorkspaceRegistry workspaces,
            ContextBinding binding, String profile) {
        try {
            return WorkspaceToolProfiles.isExternalShell(profile)
                    ? workspaces.externalShellAllowed(binding)
                    : workspaces.externalFilesAllowed(binding);
        } catch (RuntimeBrokerException unreadable) {
            return false;
        }
    }

    /**
     * Workspace resolution precedes the profile choice, so it admits either
     * negotiated external profile. The registry predicate throws so execution
     * paths fail closed; on admission an unreadable or drifted registration is
     * a permanent record defect, so the caller answers its own 409 instead of
     * the registry's retryable 503.
     *
     * プロファイル選択より先に Workspace を解決するため、ネゴシエーション済みの外部プロファイルは
     * どちらも許可する。レジストリ判定は例外を出し、実行経路では拒否する。受け入れ時に読めないか不
     * 整合な登録は恒久的な記録不備なので、レジストリの再試行可能な 503 でなく呼び出し元の 409
     * を返す。
     */
    static boolean externalExecutionAllowedOrRefuse(JdbcManagedWorkspaceRegistry workspaces,
            ContextBinding binding) {
        try {
            return workspaces.externalExecutionAllowed(binding);
        } catch (RuntimeBrokerException unreadable) {
            return false;
        }
    }

    /**
     * Resolve the revision and compile the stored definition before Workspace
     * resolution. External-profile eligibility and requested approval/plan
     * options are checked after the Workspace determines the effective profile.
     * The effective pin then passes the same requested-approval selection the
     * admission path applied inline.
     *
     * Workspace を解決する前にリビジョンを解決し、保存済み定義をコンパイルする。外部プロファイルの
     * 適格性と指定された承認・プランの選択肢は、Workspace によって有効なプロファイルが決まった後に
     * 検査する。得られた固定値に、従来の受け入れ経路と同じ承認選択の判定を適用する。
     */
    static AgentSessionPolicies.AgentPin creationPin(boolean external, JdbcManagedWorkspaceRegistry workspaces, ContextBinding binding,
            AgentSessionPolicies.AgentPin resolvedPin, SessionCreationCommand command) {
        AgentSessionPolicies.AgentPin effective = resolvedPin;
        if (external) {
            String profile = command.requestedToolProfile() == null
                    ? WorkspaceToolProfiles.EXTERNAL_FILES : command.requestedToolProfile();
            if (!WorkspaceToolProfiles.isExternal(profile)
                    || !externalProfileAllowedOrRefuse(workspaces, binding, profile)
                    || !"qwen-code".equals(command.agentId())
                    || resolvedPin.digest() != null || resolvedPin.hooks() || resolvedPin.mcp()
                    || Boolean.TRUE.equals(command.requestedPlanMode()) || command.extensionPins() != null
                    || command.memoryStoreId() != null
                    || command.input().stream().anyMatch(block -> !Set.of("input_text", "text").contains(block.get("type")))) {
                throw AgentSessionPolicies.workspaceExecutionUnavailable();
            }
            // The deployment's configured default reaches this path too, so
            // the profile's own published modes decide, not just a selection.
            // デプロイに設定された既定値もこの経路を通るため、明示的な選択だけでなく、プロファイル自身が
            // 公開するモードに基づいて決める。
            if (!WorkspaceToolProfiles.admitsExternalApprovalMode(profile, resolvedPin.approvalMode())) {
                throw AgentSessionPolicies.workspaceExecutionUnavailable();
            }
            // Session skills are content declarations persisted into the immutable creation
            // receipt; the external Worker consumes them as installed files, so admission may
            // carry them. Extension pins stay refused: package execution requires the native
            // Shell/MCP lifecycle that external profiles never negotiate.
            // Session スキルは不変の作成受領記録に保存されるコンテンツ宣言である。
            // 外部ワーカーはインストール済みファイルとして使うため受け入れに含めてよい。
            // 拡張機能の固定は引き続き拒否する。パッケージ実行にはネイティブの Shell／MCP ライフサイクルが
            // 必要で、外部プロファイルはこれをネゴシエーションしない。
            effective = new AgentSessionPolicies.AgentPin(resolvedPin.revision(), null, resolvedPin.approvalMode(),
                    profile, false, false, command.skills());
        } else if (command.requestedToolProfile() != null) {
            throw AgentSessionPolicies.workspaceExecutionUnavailable();
        }
        return selectApprovalMode(effective, command.requestedApprovalMode(), command.approvalSelectionSupported());
    }

    /** The requested approval mode, checked against the modes this pin publishes. （要求された承認モードを、この固定値が公開するモードと照合する。） */
    static AgentSessionPolicies.AgentPin selectApprovalMode(AgentSessionPolicies.AgentPin pin,
            String requested, boolean supported) {
        if (requested == null) {
            return pin;
        }
        if (!AgentSessionPolicies.availableApprovalModes(pin).contains(requested)
                && !(supported && pin.digest() == null && "yolo".equals(requested)
                        && WorkspaceToolProfiles.isPublicShell(pin.toolProfile()))) {
            throw new ManagedAgentException(400,
                    "unsupported_approval_mode",
                    "The selected approval mode is not available for this Agent.");
        }
        return new AgentSessionPolicies.AgentPin(pin.revision(), pin.digest(), requested, pin.toolProfile(),
                pin.hooks(), pin.mcp(), pin.skills());
    }

    /** The legacy v1 close refusal exempts an external-files Session on its registered EXTERNAL Workspace.
     * 旧 v1 の閉鎖拒否では、登録済み EXTERNAL Workspace 上の外部ファイル用 Session を例外とする。
     */
    static boolean admitsLegacyClose(SessionRecord session, JdbcManagedWorkspaceRegistry workspaces) {
        return WorkspaceToolProfiles.isExternal(session.toolProfile()) && workspaces.isExternal(session.workspace());
    }

    /**
     * Whether an external Session's own approval selection is refused: its
     * registered profile stopped allowing it, or the Session became a child
     * lineage whose policy belongs to its parent. A non-external Session is
     * never refused here.
     *
     * 外部 Session 自身の承認モード選択を拒否するかどうか。登録済みプロファイルがそのモードを許さ
     * なくなった場合か、親がポリシーを決める子の系譜になった場合が該当する。外部でない Session
     * はここでは拒否しない。
     */
    static boolean refusesApprovalSelection(SessionRecord session,
            JdbcManagedWorkspaceRegistry workspaces, AgentSessionQueries sessionQueries) {
        return WorkspaceToolProfiles.isExternal(session.toolProfile())
                && (!externalProfileAllowedOrRefuse(workspaces, session.workspace(), session.toolProfile())
                        || sessionQueries.findChildLineage(session.tenantId(), session.sessionId()) != null);
    }
}
