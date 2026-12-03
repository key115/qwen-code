package com.alibaba.qwen.code.managedagent.workspace;

import com.alibaba.qwen.code.managedagent.contracts.session.TurnExecutionStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.ChildWorkspaceException;
import com.alibaba.qwen.code.managedagent.contracts.workspace.SessionWorktreeOperations;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorktreeFiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore.Descriptor;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore.Plan;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore.Row;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.session.HarnessCoordinator;
import com.alibaba.qwen.code.managedagent.session.LeaseRenewalRunner;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.fasterxml.jackson.databind.JsonNode;
import jakarta.annotation.PreDestroy;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.util.List;
import java.util.Locale;
import java.util.UUID;

// 【補足】このファイルの役割: 「セッション専用 worktree」機能のサービス層（Spring の @Service）。
// セッション作成時に、利用者が選んだ Git リポジトリから `git worktree add` で専用ブランチの作業ディレクトリを作り、
// 他のセッションと作業ファイルが混ざらないようにする。不要になったら cleanup で削除する。
// - 状態の保存と処理権（リース）の管理は SessionWorktreeStore（実装は persistence の JdbcSessionWorktreeStore）。
// - 実際の Git 操作は SessionWorktreeOperations（実装は adapters の SessionWorktreeGit）。
// - 呼び出し元: session/ManagedAgentService.java（セッション作成時に parse() / preflight()）、
//   server の api/SessionWorktreeController.java（options / list / inspect / cleanup の API）。
// - 作成・削除は API の中では行わず、scan()（1 秒ごとのスケジュール実行）が非同期に drive() で進める。
//   そのため API は「PREPARING で登録した」までを返し、利用者は状態をポーリングして READY を待つ。
@Service
public class SessionWorktreeService {
    // 【補足】1 行の処理権（リース）の有効期間 120 秒。drive() 中は LEASE_MS / 3（40 秒）ごとに延長する。
    // 複数のサーバーインスタンスが同じ行を同時に処理しないための仕組み（DB 上の楽観的なロックに相当）。
    private static final long LEASE_MS = 120_000;
    private final SessionWorktreeStore store;
    private final WorkspaceExecutionStore execution;
    private final ManagedAgentSettings properties;
    private final TurnExecutionStore sessions;
    private final HarnessCoordinator coordinator;
    private final LeaseRenewalRunner runner =
            new LeaseRenewalRunner("session-worktree-" + UUID.randomUUID(), "session-worktree-renewal");
    // 【補足】owner はこのインスタンスを識別する文字列（"session-worktree-<UUID>"）。claim() / renew() で処理権の持ち主として DB に記録される。
    private final String owner = runner.owner();
    // 【補足】git は初回利用時に git() で遅延生成する（設定値から git 実行ファイルのパスとタイムアウトを決めるため）。
    private SessionWorktreeOperations git;
    private SessionWorktreeOperations.Factory gitFactory;
    private WorktreeFiles worktreeFiles;

    // 【補足】コンストラクタ注入ではなくセッター注入（@Autowired メソッド）で受け取る依存。
    // 【推測】コンストラクタの引数を増やさずに後から追加された依存のため、この形になっている。
    @Autowired
    public void configureWorktreeFiles(WorktreeFiles files, SessionWorktreeOperations.Factory factory) {
        worktreeFiles = files;
        gitFactory = factory;
    }

    public SessionWorktreeService(SessionWorktreeStore store, WorkspaceExecutionStore execution,
            ManagedAgentSettings properties, TurnExecutionStore sessions, HarnessCoordinator coordinator) {
        this.store = store;
        this.execution = execution;
        this.properties = properties;
        this.sessions = sessions;
        this.coordinator = coordinator;
    }

    // 【補足】record は Java 16+ の不変データクラス（フィールド・コンストラクタ・getter・equals が自動生成される）。
    // Request: セッション作成リクエストの worktree 指定。baseRef は分岐元の参照（ブランチ名やコミット）。null なら HEAD。
    // Options: worktree 作成画面に出す選択肢。supported=false のとき reason に理由コードが入る。
    // Inspection: 1 つの worktree の状態と、今削除できるか（canCleanup）・できない理由（cleanupBlocker）。
    public record Request(String baseRef) { }
    public record Options(boolean supported, String reason, String baseCommit, List<String> branches,
            String currentBranch) { }
    public record Inspection(Descriptor worktree, boolean canCleanup, String cleanupBlocker) { }

    // 【補足】リクエスト JSON の worktree 項目を検証して Request に変換する。
    // - Web Shell からのリクエストはキー名が camelCase の "baseRef"、公開 API は snake_case の "base_ref"。
    // - value が null（項目なし）なら worktree を使わない意味で null を返す。
    // - 受け付けるのは「空オブジェクト {}」か「キー 1 つだけで値が空でない文字列」のみ。それ以外は 409 invalid_worktree。
    //   例: {} → Request(null)、{"baseRef":"main"} → Request("main")、{"baseRef":""} や {"x":1} → エラー。
    public static Request parse(JsonNode value, boolean webShell) {
        String key = webShell ? "baseRef" : "base_ref";
        if (value == null) {
            return null;
        }
        if (!value.isObject() || value.size() > 1 || value.size() == 1 && !value.has(key)
                || value.has(key) && (!value.get(key).isTextual() || value.get(key).asText().isBlank())) {
            throw SessionWorktreeOperations.error("invalid_worktree", "Worktree accepts only an optional local base ref.");
        }
        return new Request(value.has(key) ? value.get(key).asText() : null);
    }

    // 【補足】この環境でセッション worktree を使えるかを判定する。全条件を満たす場合のみ true。
    // 1. 設定で機能とランタイムブローカーが有効、かつランタイムが永続的なローカルプロセス（durable local process）
    // 2. プロビジョナー（ランタイムの起動方式）が "local-process"、分離単位がセッションごと（"session"）
    // 3. JVM のファイル名エンコーディング（sun.jnu.encoding）が UTF-8（非 ASCII のパス名を正しく扱うため）
    // 4. OS が Windows ではない（Git worktree とパス・シンボリックリンクの扱いを POSIX 前提で検証しているため【推測】）
    public boolean enabled() {
        var broker = properties.getRuntimeBroker();
        return broker.isSessionWorktreesEnabled() && broker.isEnabled() && broker.isDurableLocalProcess()
                && "local-process".equals(broker.getProvisioner())
                && "session".equals(broker.getBoundSessionIsolationClass())
                && StandardCharsets.UTF_8.name().equalsIgnoreCase(System.getProperty("sun.jnu.encoding", ""))
                && !System.getProperty("os.name", "").toLowerCase(Locale.ROOT).startsWith("windows");
    }

    // 【補足】worktree 作成画面に出す選択肢（分岐元コミット・ブランチ一覧・現在のブランチ）を返す。
    // 権限が無い場合だけは例外を投げ、それ以外の失敗（Git リポジトリでない等）は supported=false と理由コードで返す。
    // 途中までに取れた currentBranch は失敗時も返す（画面表示用）。
    public Options options(String tenant, String actor, WorkspaceSelection selection, String baseRef) {
        store.authorizeOptions(tenant, actor, selection.workspaceId());
        if (!enabled()) {
            return new Options(false, "worktree_unsupported", null, List.of(), null);
        }
        String currentBranch = null;
        try {
            var source = store.source(tenant, actor, selection);
            currentBranch = git().currentBranch(source.root(), source.resolved().binding().getCwdRelative());
            var located = git().source(source.root(), source.resolved().binding().getCwdRelative(), baseRef);
            return new Options(true, null, located.commit(), located.branches(), currentBranch);
        } catch (RuntimeException exception) {
            return new Options(false, code(exception), null, List.of(), currentBranch);
        }
    }

    // 【補足】セッション作成前の事前確認。作成元を検証し、worktree の作成計画（Plan）を組み立てて返す。
    // ここではまだディレクトリを作らない。ManagedAgentService が Plan を SessionWorktreeStore.admit() で
    // PREPARING として保存し、後で scan() → drive() → git().prepare(plan) が実際に作成する。
    // 計画の主な値:
    // - id: ハイフンを除いた UUID（worktree の ID）
    // - target: ".qwen-managed-worktrees/<id>"（ストレージルートからの相対パス）
    // - cwd: 元の作業ディレクトリがリポジトリのサブディレクトリなら、worktree 内の同じサブディレクトリ
    //   （例: offset が "pkg/a" なら ".qwen-managed-worktrees/<id>/pkg/a"）
    // - ブランチ名: "worktree-managed-<id>"
    public Plan preflight(String tenant, String actor, WorkspaceSelection selection, Request request) {
        if (!enabled()) {
            throw SessionWorktreeOperations.error("worktree_unsupported", "Session worktrees require a supported local Runtime.");
        }
        var source = store.source(tenant, actor, selection);
        try {
            var binding = source.resolved().binding();
            var located = git().source(source.root(), binding.getCwdRelative(), request.baseRef());
            String id = UUID.randomUUID().toString().replace("-", "");
            String target = SessionWorktreeOperations.CONTAINER + "/" + id;
            String cwd = ".".equals(located.offset()) ? target : target + "/" + located.offset();
            return new Plan(tenant, binding.getWorkspaceId(), binding.getWorkspaceGeneration(), binding.getStorageId(),
                    binding.getCwdRelative(), binding.getContextConfigRef(), binding.getContextRevision(), source.root().toString(),
                    worktreeFiles.identity(source.root()), located.repositoryRelative(), located.offset(), located.commonDirectory(),
                    located.commonIdentity(), request.baseRef(), located.commit(), id, target, cwd, "worktree-managed-" + id,
                    source.storageIdentity());
        } catch (ChildWorkspaceException exception) {
            throw SessionWorktreeOperations.error("worktree_layout_unsupported", exception.getMessage());
        }
    }

    public List<Descriptor> list(String tenant, String actor, String workspace) {
        return store.list(tenant, actor, workspace);
    }

    // 【補足】worktree の状態と「今削除できるか」を返す。削除できない理由（blocker）は次の順に最初に見つかったもの:
    // 1. ストアが記録している理由（セッションがまだ使用中など）
    // 2. READY なら Git 上の理由（未コミットの変更、進行中の merge/rebase など）
    // 3. 状態が ready / failed 以外（作成中・削除中など）なら、その状態名かエラーコード
    // 4. 作成者本人でなければ worktree_forbidden（参照はできても削除は作成者のみ）
    public Inspection inspect(String tenant, String actor, String workspace, String id) {
        Row row = store.get(tenant, actor, workspace, id, false);
        Descriptor descriptor = store.describe(tenant, row.sessionId());
        String blocker = store.cleanupBlocker(row);
        if (blocker == null && "READY".equals(row.state())) {
            try {
                blocker = git().cleanupBlocker(row.plan(), row.identityJson());
            } catch (RuntimeException exception) {
                blocker = code(exception);
            }
        }
        if (!List.of("ready", "failed").contains(descriptor.state()) && blocker == null) {
            blocker = descriptor.errorCode() == null ? "worktree_" + descriptor.state() : descriptor.errorCode();
        }
        if (!row.actor().equals(actor) && blocker == null) {
            blocker = "worktree_forbidden";
        }
        return new Inspection(descriptor, blocker == null, blocker);
    }

    // 【補足】削除要求を記録するだけ（key は冪等キー。同じ要求の再送で二重処理しない）。実際の削除は scan() が非同期に行う。
    public Descriptor cleanup(String tenant, String actor, String workspace, String id, String key) {
        return store.cleanup(tenant, actor, workspace, id, key).descriptor();
    }

    // 【補足】Spring の @Scheduled により、前回の実行終了から一定間隔（既定 1000ms）ごとに呼ばれる定期処理。
    // 1. 停止確認待ちで BLOCKED になった行のうち、保守用の保持が解けたものを再開可能に戻す
    // 2. worktree の作成に失敗したセッションの「初期ターン」（最初のユーザーメッセージ）を失敗扱いにする
    //    （これが無いと、worktree を待っているターンが永遠に送信されないまま残る）
    // 3. 処理すべき行（作成待ち・削除待ち）を 1 件ずつ drive() で処理する
    @Scheduled(scheduler = "sessionWorktreeScheduler", fixedDelayString = "${qwen.managed-agent.session-worktree.scan-delay:1000}")
    public void scan() {
        store.resumeStopped();
        for (String[] failure : store.failedInitialSessions()) {
            sessions.failWorktreeInitialTurns(failure[0], failure[1], failure[2] == null ? "worktree_unavailable" : failure[2]);
        }
        for (Row candidate : store.due()) {
            drive(candidate);
        }
    }

    // 【補足】1 行分の worktree 作成（PREPARING）または削除（REMOVING）を進める中心処理。手順:
    // 1. claim() で処理権を取る。他インスタンスが処理中なら null なので何もしない。
    // 2. 40 秒ごとに renew() で処理権を延長するバックグラウンド処理を開始（try-with-resources で終了時に止まる）。
    // 3. 作成待ちなのにセッションが既に ACTIVE でなく、まだ作成記録もない場合（作成途中でセッションが閉じられた等）:
    //    ディレクトリが既にあれば READY、無ければ FAILED（worktree_session_closed）として終える。
    // 4. 削除の場合、ストアが記録した削除不可の理由があれば削除せず READY に戻す。
    // 5. holdForMaintenance でストレージを保守用に確保（同じストレージでランタイムが動くのを防ぐ）し、
    //    処理権が有効な間だけ Git 操作（prepare または cleanup）を実行する。
    // 6. finally で保守用の確保を解放する。ただし Git プロセスの停止を確認できなかった場合（STOP_UNVERIFIED）は
    //    解放しない（まだ書き込み中かもしれないのにランタイムを動かすと壊れるため）。
    // 7. 成功したら状態を READY（作成）/ REMOVED（削除）に確定。作成でセッションが ACTIVE なら
    //    warmSession() でランタイムを先に起動しておき、最初のターンを速くする。
    // 失敗時の分類（catch 節）:
    // - workspace_busy: Workspace が使用中なので試行回数を増やさず後回し（defer）
    // - 一時的なエラー（retryable）かつ 15 回未満: retry（間隔を延ばして再試行）
    // - それ以外: 停止未確認・識別情報の衝突は BLOCKED（人手での確認が必要）、作成なら FAILED、
    //   削除なら READY（worktree は残っている）。作成失敗ならそのセッションの初期ターンも失敗にする。
    public void drive(Row candidate) {
        Row row = store.claim(candidate, owner, LEASE_MS);
        if (row == null) {
            return;
        }
        var renewal = runner.startFixedDelay(LEASE_MS / 3, () -> store.renew(row, owner, LEASE_MS), ignored -> {});
        boolean preparing = "PREPARING".equals(row.state());
        try (renewal) {
            if (preparing && !store.active(row) && row.identityJson() == null) {
                if (Files.exists(Path.of(row.plan().root()).resolve(row.plan().worktreeRoot()),
                        LinkOption.NOFOLLOW_LINKS)) {
                    store.complete(row, owner, "READY", worktreeFiles.verify(row.plan(), null), null);
                } else {
                    store.complete(row, owner, "FAILED", null, "worktree_session_closed");
                }
                return;
            }
            String storedBlocker = preparing ? null : store.cleanupBlocker(row);
            if (storedBlocker != null) {
                store.complete(row, owner, "READY", null, storedBlocker);
                return;
            }
            var binding = SessionWorktreeStore.storageBinding(row.plan());
            String step = execution.holdForMaintenance(binding, row.operationId(), row.generation());
            String identity = null;
            boolean stopped = true;
            try {
                identity = git().runWhileLive(renewal::isLive, () -> {
                    if (preparing) {
                        return git().prepare(row.plan());
                    }
                    String blocker = store.cleanupBlocker(row);
                    if (blocker != null) {
                        throw SessionWorktreeOperations.error(blocker, "The Session worktree is still in use or no longer authorized.");
                    }
                    git().cleanup(row.plan(), row.identityJson());
                    return null;
                });
            } catch (ChildWorkspaceException exception) {
                stopped = !ChildWorkspaceException.STOP_UNVERIFIED.equals(exception.code());
                throw exception;
            } finally {
                if (stopped) {
                    execution.releaseMaintenance(binding, row.operationId(), row.generation(), step);
                }
            }
            if (store.complete(row, owner, preparing ? "READY" : "REMOVED", identity, null)
                    && preparing && store.active(row)) {
                coordinator.warmSession(row.tenantId(), row.sessionId());
            }
        } catch (RuntimeException exception) {
            String code = code(exception);
            // 【補足】例外の種類に関わらず、保守用の確保が解放されずに残っている＝Git の停止を確認できていないので、
            // 最も慎重な扱い（BLOCKED）にするためコードを上書きする。
            if (store.maintenanceHeld(row)) {
                code = "maintenance_stop_unverified";
            }
            if ("workspace_busy".equals(code)) {
                store.defer(row, owner, code);
            } else if (!"maintenance_stop_unverified".equals(code) && row.attempts() < 15
                    && (exception instanceof ChildWorkspaceException child && child.retryable()
                    || exception instanceof RuntimeBrokerException broker && broker.isRetryable())) {
                store.retry(row, owner, code);
            } else {
                String state = "maintenance_stop_unverified".equals(code) || "worktree_identity_conflict".equals(code)
                        ? "BLOCKED" : preparing ? "FAILED" : "READY";
                store.complete(row, owner, state, null, code);
                if (preparing) {
                    sessions.failWorktreeInitialTurns(row.tenantId(), row.sessionId(), code);
                }
            }
        }
    }

    // 【補足】Git 操作の実装を初回だけ生成して使い回す（遅延初期化）。synchronized で複数スレッドからの同時生成を防ぐ。
    private synchronized SessionWorktreeOperations git() {
        if (git == null) {
            var broker = properties.getRuntimeBroker();
            git = gitFactory.create(broker.getChildWorkspaceGit(), broker.getChildWorkspaceGitTimeout());
        }
        return git;
    }

    // 【補足】例外を API で返すエラーコード文字列に変換する。
    // switch 式の `instanceof X x` はパターンマッチング（Java 16+）で、型判定とキャストを同時に行う。
    // 想定外の例外は worktree_git_unavailable（Git が使えない状態）として扱う。
    private static String code(RuntimeException exception) {
        if (exception instanceof ManagedAgentException managed) {
            return managed.getCode();
        }
        if (exception instanceof ChildWorkspaceException child) {
            return switch (child.code()) {
                case ChildWorkspaceException.STOP_UNVERIFIED -> "maintenance_stop_unverified";
                case ChildWorkspaceException.LAYOUT -> "worktree_layout_unsupported";
                case ChildWorkspaceException.UNSAFE_CONFIG -> "worktree_config_unsupported";
                default -> "worktree_git_failed";
            };
        }
        if (exception instanceof RuntimeBrokerException broker) {
            return broker.getCode();
        }
        return "worktree_git_unavailable";
    }

    // 【補足】Spring がこの Bean を破棄するとき（アプリ終了時）に呼ばれ、延長処理のスレッドと Git 操作の実装を閉じる。
    @PreDestroy
    void stop() {
        runner.close();
        if (git != null) {
            git.close();
        }
    }
}
