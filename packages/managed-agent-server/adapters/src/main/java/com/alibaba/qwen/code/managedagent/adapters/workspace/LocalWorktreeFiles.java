package com.alibaba.qwen.code.managedagent.adapters.workspace;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorktreeFiles;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore.Plan;

import java.nio.file.Path;
import java.util.Map;
// 【補足】このファイルの役割: WorktreeFiles インターフェース（contracts 側）を、ローカルファイルシステム上の
// Git worktree を直接調べる SessionWorktreeGit の static メソッドへ委譲するだけのアダプター。
// Git コマンドを実行せずにファイルの識別情報（inode・作成時刻など）を検証する処理群を、
// インスタンスとして注入できる形にしている。
// 生成元: server/.../config/ManagedAgentConfiguration、maintenance/WorkspaceIdentityReattestationMain。
public final class LocalWorktreeFiles implements WorktreeFiles {
    public String verify(Plan plan, String savedIdentity) { return SessionWorktreeGit.verify(plan, savedIdentity); }
    public void requireRoot(Plan plan) { SessionWorktreeGit.requireRoot(plan); }
    public String currentBranch(String verifiedIdentity) { return SessionWorktreeGit.currentBranch(verifiedIdentity); }
    public String identity(Path path) { return SessionWorktreeGit.identity(path); }
    public Map<String, String> reattest(Plan plan, String savedIdentity, String volumeUuid) {
        return SessionWorktreeGit.reattest(plan, savedIdentity, volumeUuid);
    }
}
