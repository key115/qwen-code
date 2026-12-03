package com.alibaba.qwen.code.managedagent.contracts.workspace;

import java.nio.file.Path;
import java.util.List;
import java.util.function.BooleanSupplier;
import java.util.function.Supplier;

// 【補足】このファイルの役割: 子 Workspace（親のリポジトリから git worktree で作る子エージェント用の
// 作業ツリー）を扱う Git 操作の契約。実装は adapters の ChildWorktreeGit（git コマンドを子プロセスで実行）。
// control-plane の ChildWorkspaceService が次の順で呼び出す（「決定 N」は設計文書の決定事項番号）:
//   1. 準備: layout() で親の作業ディレクトリのリポジトリ配置を検証 → open() → base()（親のスナップショット
//      コミット）→ pin() で base を参照として固定 → create() で base に detached な worktree を作る
//   2. 完了（マージ）: open() で再検証 → result()（子の作業内容をコミット化）→ pin() で結果を固定 →
//      merge()（base を起点にした三方向マージを作業ツリーに触れず計算）→ 競合がなければ apply() で親の作業ツリーへ書き込む
//   3. 後片付け: discard() で worktree・子が作った参照・固定参照を削除
// 各ステップは runWhileLive() の中で実行され、処理権（claim）を失ったら Git コマンドを止める。
// session* 系のメソッドは、セッション専用 worktree（SessionWorktreeGit）から再利用される版。
public interface ChildWorktreeOperations {
    // 【補足】ストレージルート直下の予約ディレクトリ。全ての子 Workspace はこの下に置かれる。
    public static final String CONTAINER = ".qwen-child-workspaces";

    // 【補足】base や result のコミットを GC で消されないよう固定する参照（ref）の接頭辞。
    // 実際の参照名は refs/qwen/child-workspaces/<子WorkspaceID>/<名前>。
    public static final String PIN_PREFIX = "refs/qwen/child-workspaces/";

    // 【補足】マージ競合時に報告する競合パスの最大件数（API 応答が肥大化しないよう上限を設ける）。
    public static final int MAX_CONFLICT_PATHS = 100;

    // 【補足】特定済みのリポジトリ。top は作業ツリーの最上位、gitDir はその worktree 用の .git ディレクトリ、
    // commonDir は複数 worktree で共有される本体の .git ディレクトリ。いずれも実体解決済みでストレージルート内にある。
    public record Repository(Path top, Path gitDir, Path commonDir) {
    }

    // 【補足】親のリポジトリの位置。repositoryRelative はストレージルートからの相対パス、
    // offset はリポジトリ最上位から作業ディレクトリまでの相対パス（最上位なら "."）。
    public record Layout(String repositoryRelative, String offset) {
    }

    // 【補足】三方向マージの結果。parentTree は計算時点の親のツリー、mergedTree はマージ後のツリー、
    // conflicts は競合したパス（空ならクリーンなマージ）。
    public record Merge(String parentTree, String mergedTree, List<String> conflicts) {
        public boolean clean() {
            return conflicts.isEmpty();
        }
    }

    // 【補足】Git のバージョンを返す。2.40 未満（merge-tree でマージベースを明示できない）は拒否する。
    public String requireSupportedVersion();

    // 【補足】任意の git サブコマンドを実行して標準出力のバイト列を返す（SessionWorktreeGit 用）。失敗時は ChildWorkspaceException(GIT)。
    public byte[] sessionCommand(Path directory, Path root, List<String> arguments);

    // 【補足】実行器専用の作業領域を削除する。以後この実行器は使えない。
    public void close();

    // 【補足】子 Workspace のディレクトリ（ストレージルートからの相対パス）。例: ".qwen-child-workspaces/cw_123"
    public static String childDirectory(String childWorkspaceId) {
        return CONTAINER + "/" + childWorkspaceId;
    }

    // 【補足】子セッションの作業ディレクトリ。親がリポジトリのサブディレクトリ（offset）で作業していたなら、
    // 子も worktree 内の同じサブディレクトリで作業する。例: offset="src" → ".qwen-child-workspaces/cw_123/src"
    public static String childCwd(String childWorkspaceId, String offset) {
        return ".".equals(offset) ? childDirectory(childWorkspaceId)
                : childDirectory(childWorkspaceId) + "/" + offset;
    }

    // 【補足】親の作業ディレクトリのリポジトリを特定し、配置を検証する（ルート内・予約ディレクトリ外・
    // bare/sparse でない・危険な設定がない）。満たさなければ ChildWorkspaceException(LAYOUT など)。
    public Layout layout(Path root, String parentCwdRelative);

    // 【補足】layout() のセッション worktree 用の版。
    public Layout sessionLayout(Path root, String cwdRelative);

    // 【補足】記録済みリポジトリを後続ステップで開き直し、layout() で確認した条件を再検証する
    // （その間にモデルがファイル配置を変えた可能性があるため、前の確認結果を信用しない）。
    public Repository open(Path root, String repositoryRelative);

    // 【補足】open() のセッション worktree 用の版。
    public Repository sessionOpen(Path root, String repositoryRelative);

    // 【補足】作業ツリーの現在の内容（未コミット・未追跡を含む）を、専用インデックス経由で parent の上に
    // コミットしたスナップショットのコミット ID を返す。リポジトリ自身のインデックスや HEAD は変更しない。
    public String snapshot(Path root, Repository repository, Path directory, String parent);

    // 【補足】子 Workspace の起点（base）コミット。親のスナップショットに子の ID 入りメッセージを付けるので、
    // 同じ親状態から作った子同士でも base が別々になり、同じ子で再計算すれば同じコミットになる。
    public String base(Path root, Repository repository, String childWorkspaceId);

    // 【補足】commit の中に offset のディレクトリがあるか（"." は常に true）。
    public boolean hasDirectory(Path root, Repository repository, String commit, String offset);

    // 【補足】base に detached HEAD の worktree を作る。前回の試行で作成済みならそれを認識する（冪等）。
    public void create(Path root, Repository repository, String childWorkspaceId, String base);

    // 【補足】子の worktree の内容を base の上にコミットした「子の結果」コミット ID を返す。
    public String result(Path root, Repository repository, String childWorkspaceId, String base);

    // 【補足】base を共通祖先として、親の現在の状態と子の result を三方向マージする（作業ツリー・インデックスには触れない）。
    public Merge merge(Path root, Repository repository, String base, String result);

    // 【補足】マージ済みツリーを親の作業ツリーへ書き込む。親ツリーとの差分パスのうち、現在の内容が
    // 親版かマージ版のままのものだけを書く（他で変更されたファイルは上書きしない）。中断後の再開にも対応。
    public void apply(Path root, Repository repository, String parentTree, String mergedTree);

    // 【補足】子の worktree、子が作成した参照、base の固定参照を削除する。keepResult=true なら結果の固定参照は残す。
    public void discard(Path root, String repositoryRelative, String childWorkspaceId, boolean keepResult);

    // 【補足】commit を refs/qwen/child-workspaces/<id>/<name> に固定する（GC 回収や再計算のずれを防ぐ）。
    public void pin(Path root, Repository repository, String childWorkspaceId, String name, String commit);

    // 【補足】固定参照が指すコミット。無ければ null。
    public String pinned(Path root, Repository repository, String childWorkspaceId, String name);

    // 【補足】work を実行する間、全ての Git コマンドを live（処理権がまだあるか）に紐付ける。
    // 処理権を失うと新しいコマンドは開始されず、実行中のコマンドは強制終了される。
    // これにより、行を引き継いだ別ワーカーと古いワーカーが同時に書き込む事故を防ぐ。
    public <T> T runWhileLive(BooleanSupplier live, Supplier<T> work);
}
