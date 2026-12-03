package com.alibaba.qwen.code.managedagent.repository;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry.ResolvedBinding;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;

import java.nio.file.Path;
import java.util.List;
import java.util.Locale;

// 【補足】このファイルの役割: 「セッション専用 worktree」（セッション作成時に、選んだリポジトリから `git worktree add`
// で専用ブランチの作業ディレクトリを作る機能）の状態を DB に保存するストアの契約。実際の Git 操作は
// SessionWorktreeOperations（adapters の SessionWorktreeGit）が行い、ここは計画・状態・処理権を管理する。
// - 実装は persistence の JdbcSessionWorktreeStore。
// - 利用元: control-plane の SessionWorktreeService（scan() が 1 秒ごとに due() の行を drive() で処理）、
//   server の SessionWorktreeController（API）、ManagedAgentService / ManagedUserMessagePolicy（準備完了の確認）。
// 状態の流れ: PREPARING（作成待ち）→ READY（作成済み）→ cleanup 要求で REMOVING（削除待ち）→ REMOVED（削除済み）。
// 失敗時は FAILED、人手が必要な異常（プロセス停止を確認できない・識別情報の衝突）は BLOCKED。
// drive() の手順: claim() で処理権を取る → renew() で定期延長しながら Git 操作 → complete() / retry() / defer() で確定。
public interface SessionWorktreeStore {
    // 【補足】この種類の操作・リソースを識別する文字列。
    public static final String KIND = "SESSION_WORKTREE";

    // 【補足】worktree の作成計画。セッション作成時に確定して保存し、以後の全ステップがこの計画どおりかを検証する。
    // - 作成元: workspaceId / workspaceGeneration / storageId（どのストレージか）、sourceCwdRelative（元の作業ディレクトリ）、
    //   contextConfigRef / contextRevision（元のコンテキスト設定）
    // - 検証用: root と rootIdentity（ストレージルートとその識別情報）、commonDirectory / commonIdentity（共有 .git とその識別情報）
    // - Git: repositoryRelative / sourceOffset（リポジトリ位置とサブディレクトリ）、baseRef / baseCommit（分岐元）、branch（新ブランチ名）
    // - 作成先: worktreeId、worktreeRoot（ルートからの相対パス）、cwdRelative（セッションの作業ディレクトリ）
    // - storageIdentity: ストレージの識別情報（古い記録では null。19 引数の補助コンストラクタが null を入れる）
    public record Plan(String tenantId, String workspaceId, long workspaceGeneration, String storageId,
            String sourceCwdRelative, String contextConfigRef, long contextRevision, String root, String rootIdentity,
            String repositoryRelative, String sourceOffset, String commonDirectory, String commonIdentity,
            String baseRef, String baseCommit, String worktreeId, String worktreeRoot, String cwdRelative, String branch,
            String storageIdentity) {
        public Plan(String tenantId, String workspaceId, long workspaceGeneration, String storageId,
                String sourceCwdRelative, String contextConfigRef, long contextRevision, String root, String rootIdentity,
                String repositoryRelative, String sourceOffset, String commonDirectory, String commonIdentity,
                String baseRef, String baseCommit, String worktreeId, String worktreeRoot, String cwdRelative, String branch) {
            this(tenantId, workspaceId, workspaceGeneration, storageId, sourceCwdRelative, contextConfigRef, contextRevision,
                    root, rootIdentity, repositoryRelative, sourceOffset, commonDirectory, commonIdentity, baseRef,
                    baseCommit, worktreeId, worktreeRoot, cwdRelative, branch, null);
        }
        // 【補足】作成元（元の作業ディレクトリ）のバインディングを組み立てる。
        public ContextBinding source() {
            return new ContextBinding(tenantId, workspaceId, workspaceGeneration, storageId, sourceCwdRelative,
                    contextConfigRef, contextRevision);
        }

        // 【補足】セッションが実際に使うバインディング（作業ディレクトリを worktree 内の cwdRelative に差し替え、
        // コンテキストのリビジョンを 1 から始める）を作る。作成元が計画時から変わっていれば worktree_source_changed。
        public ResolvedBinding target(ResolvedBinding source) {
            if (!source().equals(source.binding())) {
                throw error("worktree_source_changed");
            }
            return new ResolvedBinding(new ContextBinding(tenantId, workspaceId, workspaceGeneration, storageId,
                    cwdRelative, source.binding().getContextConfigRef(), 1), source.configRef(), source.policyRef());
        }
    }

    // 【補足】API で返す worktree の説明。state は小文字の状態名、operationId は進行中の操作、errorCode は直近のエラー。
    public record Descriptor(String id, String sessionId, String workspaceId, String state, String branch,
            String baseCommit, String cwdRelative, String operationId, long revision, String errorCode) {
        public String worktreeId() {
            return id;
        }
    }

    // 【補足】DB の 1 行。claimedBy / generation / claimUntil は処理権（誰が・何世代目として・いつまで）、
    // phase は処理段階、attempts は再試行回数、identityJson は作成後に確認した worktree の識別情報、actor は作成者。
    public record Row(String tenantId, String sessionId, String workspaceId, String worktreeId, String state,
            Plan plan, String identityJson, String operationId, String claimedBy, long generation,
            Long claimUntil, String phase, int attempts, long revision, String errorCode, String actor) {
        public Descriptor descriptor() {
            return descriptor(plan.branch());
        }

        // 【補足】branch を指定する版は、現在チェックアウト中のブランチ名で表示を上書きしたいとき用。
        public Descriptor descriptor(String branch) {
            return new Descriptor(worktreeId, sessionId, workspaceId, state.toLowerCase(Locale.ROOT), branch,
                    plan.baseCommit(), plan.cwdRelative(), operationId, revision, errorCode);
        }
    }

    // 【補足】作成元の解決結果（バインディング・ストレージルートの実パス・ストレージの識別情報）。
    public record SourceLocation(ResolvedBinding resolved, Path root, String storageIdentity) { }

    // 【補足】利用者が選んだ Workspace とディレクトリを、権限を確認したうえで作成元として解決する。
    public SourceLocation source(String tenant, String actor, WorkspaceSelection selection);

    // 【補足】worktree の作成オプション（ブランチ一覧など）を見る権限があるか確認する。
    public void authorizeOptions(String tenant, String actor, String workspace);

    // 【補足】worktree を使うセッションの状態が ACTIVE か。
    public boolean active(Row row);

    // 【補足】セッションの worktree の説明（無ければ null）。
    public Descriptor describe(String tenant, String session);

    // 【補足】セッション作成の受け付けと同時に、worktree の計画を PREPARING として登録する。
    public void admit(String tenant, String actor, String session, Plan plan, ResolvedBinding source);

    // 【補足】worktree を ID で取得する。write=true なら変更操作の権限も確認する。
    public Row get(String tenant, String actor, String workspace, String id, boolean write);

    public List<Descriptor> list(String tenant, String actor, String workspace);

    // 【補足】今処理すべき行（PREPARING / REMOVING で、実行可能時刻を過ぎ、処理権が空いているもの。最大 20 件）。
    public List<Row> due();

    // 【補足】worktree が FAILED / BLOCKED になったのに、初期ターンがまだ送信前（ACCEPTED）のまま残っているセッションの一覧。
    // 各要素は [tenant, session, errorCode]。SessionWorktreeService がそのターンを失敗させる。
    public List<String[]> failedInitialSessions();

    // 【補足】処理権の取得（取れなければ null）と、期限の延長（失っていれば false）。
    public Row claim(Row row, String owner, long leaseMillis);

    public boolean renew(Row row, String owner, long leaseMillis);

    // 【補足】処理を確定させ、状態を state（READY / REMOVED / FAILED / BLOCKED）にする。処理権を失っていれば false。
    public boolean complete(Row row, String owner, String state, String identity, String error);

    // 【補足】defer: Workspace が使用中（workspace_busy）なので、試行回数を増やさずに後回しにする。
    // retry: 一時的な失敗なので、試行回数を増やし、指数的に延びる間隔（最大 60 秒）の後で再試行する
    // （SessionWorktreeService は 15 回まで）。defer の待ち時間は 1 秒。
    public void defer(Row row, String owner, String error);

    public void retry(Row row, String owner, String error);

    // 【補足】Git プロセスの停止を確認できず BLOCKED（maintenance_stop_unverified）になった行を少しずつ調べ、
    // 保守用の保持が解けていれば処理を再開できる状態に戻す（scan() の最初に呼ばれる）。
    public void resumeStopped();

    // 【補足】保守用の保持（holdForMaintenance）がまだ残っているか（Git プロセスの停止を確認できなかった場合など）。
    public boolean maintenanceHeld(Row row);

    // 【補足】worktree の削除を要求する（冪等キー付き）。実際の削除は scan() が非同期に行う。
    public Row cleanup(String tenant, String actor, String workspace, String id, String idempotencyKey);

    // 【補足】DB 上の情報から分かる削除の妨げのコード。無ければ null。例: 作成者に権限が無い（worktree_forbidden）、
    // セッションがまだ閉じられていない（worktree_session_active）、Runtime がまだ使っている（worktree_runtime_busy）。
    public String cleanupBlocker(Row row);

    // 【補足】Workspace のストレージ全体（cwd="."）を表すバインディング。保守用の保持を取るときに使う。
    public static ContextBinding storageBinding(Plan plan) {
        return new ContextBinding(plan.tenantId(), plan.workspaceId(), plan.workspaceGeneration(), plan.storageId(),
                ".", plan.contextConfigRef(), plan.contextRevision());
    }

    // 【補足】worktree が要求された操作を実行できないときの 409 エラー。
    public static ManagedAgentException error(String code) {
        return new ManagedAgentException(409, code, "The Session worktree cannot perform this operation (" + code + ").");
    }
}
