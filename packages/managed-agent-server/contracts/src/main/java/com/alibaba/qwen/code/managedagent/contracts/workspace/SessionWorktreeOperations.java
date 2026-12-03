package com.alibaba.qwen.code.managedagent.contracts.workspace;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore.Plan;

import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.function.BooleanSupplier;
import java.util.function.Supplier;

// 【補足】このファイルの役割: 「セッション専用 worktree」（セッションごとに `git worktree add` で
// 別ブランチの作業ディレクトリを作り、他のセッションと作業を分離する機能）の Git 操作の契約。
// 実装は adapters の SessionWorktreeGit（ChildWorktreeGit を包む）。server の ManagedAgentConfiguration が
// Factory を Bean 化し、control-plane の SessionWorktreeService が source → prepare → (利用) →
// cleanupBlocker → cleanup の順で呼ぶ。計画（Plan）の永続化は SessionWorktreeStore が担う。
// AutoCloseable なので try-with-resources で使い終わりに close() される。
public interface SessionWorktreeOperations extends AutoCloseable {
    // 【補足】セッション worktree を置く、ストレージルート直下の予約ディレクトリ名。
    String CONTAINER = ".qwen-managed-worktrees";
    // 【補足】worktree の作成元の情報。repositoryRelative / offset はリポジトリの位置と作業サブディレクトリ、
    // commonDirectory / commonIdentity は共有 .git ディレクトリとその識別情報（すり替え検出用）、
    // commit は分岐元コミット、branches は UI で選択肢に出すブランチ一覧。
    public record Source(String repositoryRelative, String offset, String commonDirectory,
            String commonIdentity, String commit, List<String> branches) { }
    // 【補足】git 実行ファイルのパスとコマンドのタイムアウトから実装を生成するファクトリ。
    public interface Factory {
        public SessionWorktreeOperations create(String git, Duration timeout);
    }
    // 【補足】work 実行中の Git コマンドを live（処理権の有無）に紐付ける。処理権を失えばコマンドを止める。
    public <T> T runWhileLive(BooleanSupplier live, Supplier<T> work);
    // 【補足】このインターフェースの操作が返すエラーは全て HTTP 409（状態の衝突）で、code で原因を区別する。
    public static ManagedAgentException error(String code, String message) {
        return new ManagedAgentException(409, code, message);
    }

    // 【補足】cwd（ルートからの相対パス）と baseRef（省略時 HEAD）を検証し、worktree の作成元を返す。
    public Source source(Path root, String cwd, String baseRef);

    // 【補足】cwd のリポジトリで現在チェックアウトされているブランチ名を返す。
    public String currentBranch(Path root, String cwd);

    // 【補足】計画どおりに worktree を作成し（途中で落ちても再実行可能）、作成後の識別情報を返す。
    public String prepare(Plan plan);

    // 【補足】worktree を削除してはいけない理由（未コミットの変更・進行中の Git 操作など）のコードを返す。無ければ null。
    public String cleanupBlocker(Plan plan, String savedIdentity);

    // 【補足】削除を妨げる理由がなければ worktree を削除する。savedIdentity は DB に保存した識別情報で、すり替え検出に使う。
    public void cleanup(Plan plan, String savedIdentity);

    @Override
    public void close();
}
