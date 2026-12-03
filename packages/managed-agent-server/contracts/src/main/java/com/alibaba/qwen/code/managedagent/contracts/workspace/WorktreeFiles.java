package com.alibaba.qwen.code.managedagent.contracts.workspace;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore.Plan;

import java.nio.file.Path;
import java.util.Map;
// 【補足】このファイルの役割: セッション worktree を Git コマンドを使わずにファイルシステムだけで検証する契約。
// 実装は adapters の LocalWorktreeFiles（SessionWorktreeGit の static メソッドへ委譲）。
// persistence の JdbcSessionWorktreeStore / AgentExecutionOperations / JdbcManagedUserMessageStore などが、
// ターン実行やメッセージ受付の前に「worktree がすり替えられていないか」を確認するために使う。
public interface WorktreeFiles {
    // 【補足】現在の worktree の識別情報を取得し、作成完了時の記録や savedIdentity と一致することを確認して返す。
    public String verify(Plan plan, String savedIdentity);
    // 【補足】ストレージのルートと共通 Git ディレクトリが計画時と同じ実体であることを要求する（違えば例外）。
    public void requireRoot(Plan plan);
    // 【補足】検証済み識別情報が指す gitdir の HEAD を直接読み、現在のブランチ名を返す。
    public String currentBranch(String verifiedIdentity);
    // 【補足】パスのファイル識別情報（inode・作成時刻など）を返す。シンボリックリンク等は拒否する。
    public String identity(Path path);

    // 【補足】旧形式の識別情報で記録された worktree を新形式へ再証明（re-attestation）する。
    // 保守コマンド WorkspaceIdentityReattestationMain 用で、既定では未対応として例外を投げる。
    default Map<String, String> reattest(Plan plan, String savedIdentity, String volumeUuid) {
        throw new UnsupportedOperationException("Offline worktree re-attestation is unavailable");
    }
}
