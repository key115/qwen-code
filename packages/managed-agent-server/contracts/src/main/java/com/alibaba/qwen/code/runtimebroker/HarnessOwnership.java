package com.alibaba.qwen.code.runtimebroker;

/**
 * Says who owns the Harness fences on a Runtime binding. A Session-isolated
 * binding belongs to the Harness Session its isolation key names; a
 * Workspace-isolated local Workspace binding is shared, so each Runtime
 * Session and execution on it answers for its own Harness Session.
 *
 * 日本語
 * Runtime の紐付けで Harness の所有権検査をどの単位で行うかを示す。Session 分離の紐付けは分離キーが
 * 指す Harness Session が所有する。Workspace 分離のローカル Workspace の紐付けは共有されるため、
 * 各 Runtime Session とその上の実行が、それぞれ自身の Harness Session に属する。
 */
public final class HarnessOwnership {
    private HarnessOwnership() {
    }

    /** Whether Runtime Sessions of several Harness Sessions may share this binding. （複数の Harness Session に属する Runtime Session が、この紐付けを共有できるかを返す。） */
    public static boolean sharesRuntimeSessions(RuntimeProvisionRequest request) {
        return request != null
                && "workspace".equals(request.getScope().getIsolationClass())
                && request.isManagedContext()
                && (com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.LOCAL_PROCESS
                                .equals(request.getProvisionerKind())
                        || WorkspaceExecutionProfile.isExternalWorkspaceRequest(request))
                && WorkspaceExecutionProfile.admitsCapabilityDigest(request.getScope().getCapabilityDigest());
    }
}
