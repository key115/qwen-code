package com.alibaba.qwen.code.managedagent.workspace;

import com.alibaba.qwen.code.managedagent.adapters.workspace.ChildWorktreeGit;
import com.alibaba.qwen.code.managedagent.adapters.workspace.SessionWorktreeGit;
import com.alibaba.qwen.code.managedagent.api.SessionWorktreeController;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.workspace.ChildWorkspaceException;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.persistence.JdbcSessionWorktreeStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry.ResolvedBinding;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore.Plan;
import com.alibaba.qwen.code.managedagent.session.HarnessCoordinator;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.ArgumentMatchers.isNull;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: SessionWorktreeGit（セッション専用の Git worktree を作成・検証・削除する低レベル処理）を、
// 一時ディレクトリ（@TempDir）上の本物の git リポジトリと git コマンドで検証するテスト。
// 用語:
// - Plan: worktree の作成計画（ストレージのルート、リポジトリ位置、基準コミット baseCommit、作成先 worktreeRoot、ブランチ名など）。
// - CONTAINER（.qwen-managed-worktrees）: worktree 群と、計画 <id>.json・完了記録 <id>.ready を置くディレクトリ。
// - identity: 作成したディレクトリ・.git ファイル・gitdir の「同一性」（inode 等）を記録した JSON。後で別物に置き換わって
//   いないかを verify() で確認するために使う。
// - prepare(): worktree を作成（または途中から再開）し identity を返す。cleanupBlocker()/cleanup(): 削除可否の判定と削除。
// 全体を通した設計方針は「利用者の作業（未コミット変更・未追跡ファイル・独自ブランチ）を決して失わない」こと。
class SessionWorktreeGitTest {
    @TempDir
    Path root;
    private Path repository;
    private SessionWorktreeGit git;

    // 【補足】macOS 限定。旧形式の識別子（fileKey:作成時刻）で保存された計画と完了記録を、reattest() で
    // ボリューム UUID ベースの新形式（macos-volume/1:...）へ明示的に移行できることを検証する。違うボリューム UUID では拒否し、
    // 移行後も worktree 内の未コミット変更（再起動後も残った作業）は保たれ、削除判定は worktree_dirty になる。
    @org.junit.jupiter.api.condition.EnabledOnOs(org.junit.jupiter.api.condition.OS.MAC)
    @Test
    void explicitOfflineUpgradeKeepsAllLegacyAnchorsAndDirtyWork() throws Exception {
        Plan initial = plan("project", null);
        String stable = git.prepare(initial);
        var mapper = new ObjectMapper();
        Path checkout = target(initial);
        Path gitdir = Path.of(mapper.readTree(stable).path("gitdir").asText());
        var legacyPlan = (com.fasterxml.jackson.databind.node.ObjectNode) mapper.valueToTree(initial);
        legacyPlan.put("rootIdentity", legacyIdentity(root)).put("commonIdentity", legacyIdentity(Path.of(initial.commonDirectory())));
        Plan saved = mapper.treeToValue(legacyPlan, Plan.class);
        var identity = mapper.createObjectNode().put("target", legacyIdentity(checkout))
                .put("gitfile", legacyIdentity(checkout.resolve(".git"))).put("gitdir", gitdir.toString())
                .put("gitdirIdentity", legacyIdentity(gitdir));
        Path container = root.resolve(SessionWorktreeGit.CONTAINER);
        Files.writeString(container.resolve(saved.worktreeId() + ".json"), mapper.writeValueAsString(saved));
        Files.writeString(container.resolve(saved.worktreeId() + ".ready"), identity.toString());
        assertThat(mapper.readTree(SessionWorktreeGit.verify(saved, null))).isEqualTo(identity);
        Files.writeString(checkout.resolve("file.txt"), "valuable after reboot\n");
        String volume = com.alibaba.qwen.code.runtimebroker.host.MacOsHostIdentity.volumeUuid(root);
        assertThatThrownBy(() -> SessionWorktreeGit.reattest(saved, identity.toString(), "a".repeat(32)))
                .isInstanceOf(ManagedAgentException.class);
        var upgraded = SessionWorktreeGit.reattest(saved, identity.toString(), volume);
        Plan next = mapper.readValue(upgraded.get("plan"), Plan.class);
        assertThat(next.storageIdentity()).isEqualTo(saved.storageIdentity());
        assertThat(next.rootIdentity()).startsWith("macos-volume/1:" + volume);
        Files.writeString(container.resolve(saved.worktreeId() + ".json"), upgraded.get("plan"));
        Files.writeString(container.resolve(saved.worktreeId() + ".ready"), upgraded.get("identity"));
        assertThat(mapper.readTree(SessionWorktreeGit.verify(next, upgraded.get("identity"))))
                .isEqualTo(mapper.readTree(upgraded.get("identity")));
        assertThat(Files.readString(checkout.resolve("file.txt"))).isEqualTo("valuable after reboot\n");
        assertThat(git.cleanupBlocker(next, upgraded.get("identity"))).isEqualTo("worktree_dirty");
    }

    // 【補足】macOS 限定。計画だけ旧形式で、完了記録（identity）は既に新形式という混在状態でも reattest() で計画を
    // 新形式に移行でき、identity は変わらず verify() が通ることを検証する。
    @org.junit.jupiter.api.condition.EnabledOnOs(org.junit.jupiter.api.condition.OS.MAC)
    @Test
    void reattestUpgradesALegacyPlanOverAnAlreadyStableCompletion() throws Exception {
        Plan initial = plan("project", null);
        String stable = git.prepare(initial);
        String volume = com.alibaba.qwen.code.runtimebroker.host.MacOsHostIdentity.volumeUuid(root);
        var mapper = new ObjectMapper();
        var legacyPlan = (com.fasterxml.jackson.databind.node.ObjectNode) mapper.valueToTree(initial);
        legacyPlan.put("rootIdentity", legacyIdentity(root)).put("commonIdentity", legacyIdentity(Path.of(initial.commonDirectory())));
        Plan mixed = mapper.treeToValue(legacyPlan, Plan.class);
        Path container = root.resolve(SessionWorktreeGit.CONTAINER);
        Files.writeString(container.resolve(mixed.worktreeId() + ".json"), mapper.writeValueAsString(mixed));
        assertThatThrownBy(() -> SessionWorktreeGit.reattest(mixed, stable, "a".repeat(32)))
                .isInstanceOf(ManagedAgentException.class);
        var upgraded = SessionWorktreeGit.reattest(mixed, stable, volume);
        assertThat(upgraded.get("identity")).isEqualTo(stable);
        Plan next = mapper.readValue(upgraded.get("plan"), Plan.class);
        assertThat(next.rootIdentity()).startsWith("macos-volume/1:" + volume);
        assertThat(next.commonIdentity()).startsWith("macos-volume/1:" + volume);
        assertThat(next.storageIdentity()).isEqualTo(mixed.storageIdentity());
        Files.writeString(container.resolve(mixed.worktreeId() + ".json"), upgraded.get("plan"));
        assertThat(SessionWorktreeGit.verify(next, upgraded.get("identity"))).isEqualTo(stable);
    }

    // 【補足】旧形式の識別子（ファイルキー + 作成時刻）を作るヘルパー。
    private static String legacyIdentity(Path path) throws Exception {
        var attributes = Files.readAttributes(path, java.nio.file.attribute.BasicFileAttributes.class);
        return attributes.fileKey() + ":" + attributes.creationTime();
    }

    // 【補足】各テストの前に root/project に main ブランチで初期コミット（file.txt と src/module.txt）を持つリポジトリを作る。
    @BeforeEach
    void setup() throws Exception {
        root = root.toRealPath();
        repository = Files.createDirectory(root.resolve("project"));
        run(repository, "init", "-b", "main");
        Files.writeString(repository.resolve("file.txt"), "committed\n");
        Files.createDirectory(repository.resolve("src"));
        Files.writeString(repository.resolve("src/module.txt"), "module\n");
        run(repository, "add", ".");
        run(repository, "commit", "-m", "initial");
        git = new SessionWorktreeGit(new ChildWorktreeGit("git", Duration.ofSeconds(10)));
    }

    @AfterEach
    void close() {
        if (git != null) {
            git.close();
        }
    }

    // 【補足】ストレージのルート自体が Git リポジトリの場合、現在のブランチは読めるが、新しい worktree を
    // その中に入れ子で作ることは worktree_layout_unsupported で拒否する。拒否時にはコンテナもブランチも作らず、
    // 元リポジトリの状態（status・現在ブランチ）を一切変えないことも確認する。
    @Test
    void storageRootRepositoryKeepsCurrentModeButRefusesNewNestedCheckouts() throws Exception {
        root = repository;
        assertThat(git.currentBranch(root, ".")).isEqualTo("main");
        assertThatThrownBy(() -> git.source(root, ".", null))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("worktree_layout_unsupported"));
        Plan plan = storageRootPlan();
        assertThatThrownBy(() -> git.prepare(plan))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("worktree_layout_unsupported"));
        assertThat(Files.exists(root.resolve(SessionWorktreeGit.CONTAINER))).isFalse();
        assertThat(run(root, "status", "--porcelain=v1")).isEmpty();
        assertThat(run(root, "branch", "--list", plan.branch())).isEmpty();
        assertThat(run(root, "branch", "--show-current").strip()).isEqualTo("main");
    }

    // 【補足】上の制限が入る前に作られた（永続化済みの）ルート直下の worktree は、引き続き verify と安全な削除ができる。
    // 未コミット変更がある間は削除を拒否し、内容を元に戻すと削除でき、元リポジトリには影響しない。
    @Test
    void persistedStorageRootCheckoutCanStillBeVerifiedAndSafelyCleaned() throws Exception {
        root = repository;
        Plan plan = storageRootPlan();
        Path container = Files.createDirectory(root.resolve(SessionWorktreeGit.CONTAINER));
        var mapper = new ObjectMapper();
        Files.writeString(container.resolve(plan.worktreeId() + ".json"), mapper.writeValueAsString(plan));
        run(root, "worktree", "add", "-b", plan.branch(), "--", target(plan).toString(), plan.baseCommit());
        Path gitfile = target(plan).resolve(".git");
        Path gitdir = Path.of(run(target(plan), "rev-parse", "--absolute-git-dir").strip());
        String identity = mapper.writeValueAsString(java.util.Map.of(
                "target", SessionWorktreeGit.identity(target(plan)), "gitfile", SessionWorktreeGit.identity(gitfile),
                "gitdir", gitdir.toString(), "gitdirIdentity", SessionWorktreeGit.identity(gitdir)));
        Files.writeString(container.resolve(plan.worktreeId() + ".ready"), identity);
        assertThat(SessionWorktreeGit.verify(plan, identity)).isEqualTo(identity);
        Files.writeString(target(plan).resolve("file.txt"), "valuable\n");
        assertThat(git.cleanupBlocker(plan, identity)).isEqualTo("worktree_dirty");
        assertThatThrownBy(() -> git.cleanup(plan, identity)).isInstanceOf(ManagedAgentException.class);
        assertThat(Files.readString(target(plan).resolve("file.txt"))).isEqualTo("valuable\n");
        Files.writeString(target(plan).resolve("file.txt"), "committed\n");
        git.cleanup(plan, identity);
        assertThat(Files.exists(target(plan))).isFalse();
        assertThat(Files.readString(root.resolve("file.txt"))).isEqualTo("committed\n");
        assertThat(run(root, "branch", "--show-current").strip()).isEqualTo("main");
    }

    // 【補足】SessionWorktreeService.options() の currentBranch は、基準に指定した ref（ブランチ・タグ・コミット）に関係なく
    // 「元リポジトリの現在のブランチ」を返す。存在しない ref や不正な ref では supported=false。
    // API（SessionWorktreeController）の JSON では current_branch（スネークケース）で返る。detached HEAD では "HEAD"、
    // 機能無効時は null になる。
    @Test
    void optionsKeepCurrentBranchIndependentOfBaseAndExposeBothApiNames() throws Exception {
        run(repository, "branch", "topic");
        run(repository, "tag", "start");
        String commit = run(repository, "rev-parse", "HEAD").strip();
        var store = mock(JdbcSessionWorktreeStore.class);
        var selection = new WorkspaceSelection("workspace", "project");
        var binding = new ContextBinding("tenant", "workspace", 1, "storage", "project", "config", 1);
        when(store.source("tenant", "actor", selection)).thenReturn(new JdbcSessionWorktreeStore.SourceLocation(
                new ResolvedBinding(binding, "config", "policy"), root, null));
        var properties = new ManagedAgentProperties();
        var broker = properties.getRuntimeBroker();
        broker.setEnabled(true);
        broker.setSessionWorktreesEnabled(true);
        broker.setDurableLocalProcess(true);
        broker.setProvisioner("local-process");
        broker.setBoundSessionIsolationClass("session");
        var service = com.alibaba.qwen.code.managedagent.VerificationFixtures.configure(new SessionWorktreeService(store, mock(JdbcWorkspaceExecutionStore.class), properties,
                mock(ManagedAgentStore.class), mock(HarnessCoordinator.class)));
        try {
            for (String ref : List.of("topic", "start", commit, "missing", "../invalid")) {
                var options = service.options("tenant", "actor", selection, ref);
                assertThat(options.currentBranch()).isEqualTo("main");
                assertThat(options.supported()).isEqualTo(!List.of("missing", "../invalid").contains(ref));
                assertThat(new ObjectMapper().valueToTree(options).path("currentBranch").asText()).isEqualTo("main");
            }
            var tenant = mock(TenantContext.class);
            when(tenant.tenantId()).thenReturn("tenant");
            when(tenant.requireActorId()).thenReturn("actor");
            assertThat(new SessionWorktreeController(service).publicOptions(tenant, "workspace", "project", "topic")
                    .getBody()).containsEntry("current_branch", "main");
            run(repository, "checkout", "topic");
            assertThat(service.options("tenant", "actor", selection, null).currentBranch()).isEqualTo("topic");
            run(repository, "checkout", "--detach", commit);
            assertThat(service.options("tenant", "actor", selection, null).currentBranch()).isEqualTo("HEAD");
            broker.setSessionWorktreesEnabled(false);
            assertThat(service.options("tenant", "actor", selection, null).currentBranch()).isNull();
        } finally {
            service.stop();
        }
    }

    // 【補足】サブディレクトリ指定・コミットのない（unborn）リポジトリでも現在のブランチを返す。
    // Git でないディレクトリ（worktree_not_git）と、管理用コンテナ内（worktree_source_private）は拒否する。
    @Test
    void currentBranchHandlesNestedAndUnbornReposAndRefusesPrivateOrNonGitPaths() throws Exception {
        assertThat(git.currentBranch(root, "project/src")).isEqualTo("main");
        Path unborn = Files.createDirectory(root.resolve("unborn"));
        run(unborn, "init", "-b", "new-branch");
        assertThat(git.currentBranch(root, "unborn")).isEqualTo("new-branch");
        Files.createDirectory(root.resolve("not-git"));
        assertThatThrownBy(() -> git.currentBranch(root, "not-git"))
                .hasFieldOrPropertyWithValue("code", "worktree_not_git");
        assertThatThrownBy(() -> git.currentBranch(root, SessionWorktreeGit.CONTAINER + "/private"))
                .hasFieldOrPropertyWithValue("code", "worktree_source_private");
    }

    // 【補足】worktree は作成済みだが DB への完了記録の前に中断した状態から drive() すると、作り直さずに READY を記録する。
    // その際ワークスペース実行権限やランタイム（HarnessCoordinator）には触れず、利用者の変更も保たれる。
    @Test
    void closedSessionRecordsACompletedPreparationWithoutRestartingRuntime() throws Exception {
        Plan plan = plan("project", null);
        String identity = git.prepare(plan);
        Files.writeString(target(plan).resolve("file.txt"), "preserved after interruption\n");
        var store = mock(JdbcSessionWorktreeStore.class);
        var execution = mock(JdbcWorkspaceExecutionStore.class);
        var coordinator = mock(HarnessCoordinator.class);
        var row = new JdbcSessionWorktreeStore.Row("tenant", "session", "workspace",
                plan.worktreeId(), "PREPARING", plan, null, "operation", null, 1, null, "PREPARING", 0, 1, null, "actor");
        when(store.claim(eq(row), anyString(),
                anyLong())).thenReturn(row);
        var service = com.alibaba.qwen.code.managedagent.VerificationFixtures.configure(new SessionWorktreeService(store, execution,
                new ManagedAgentProperties(),
                mock(ManagedAgentStore.class), coordinator));
        try {
            service.drive(row);
            verify(store).complete(eq(row), anyString(),
                    eq("READY"), eq(identity), isNull());
            verifyNoInteractions(execution, coordinator);
            assertThat(Files.readString(target(plan).resolve("file.txt"))).isEqualTo("preserved after interruption\n");
        } finally {
            service.stop();
        }
    }

    // 【補足】worktree の中身は基準コミット時点の内容で固定される（元リポジトリのステージ済み・未ステージ・未追跡の変更は入らない）。
    // また作成処理が元リポジトリの作業ツリーやインデックス（index）を変更しないことを確認する。
    @Test
    void preparationFreezesCommittedContentsWithoutChangingDirtySourceOrIndex() throws Exception {
        Plan plan = plan("project", null);
        Files.writeString(repository.resolve("file.txt"), "staged\n");
        run(repository, "add", "file.txt");
        Files.writeString(repository.resolve("file.txt"), "unstaged\n");
        Files.writeString(repository.resolve("untracked.txt"), "untracked\n");
        String sourceStatus = run(repository, "status", "--porcelain=v1");
        String index = run(repository, "show", ":file.txt");
        String identity = git.prepare(plan);
        assertThat(Files.readString(target(plan).resolve("file.txt"))).isEqualTo("committed\n");
        assertThat(Files.exists(target(plan).resolve("untracked.txt"))).isFalse();
        assertThat(run(repository, "status", "--porcelain=v1")).isEqualTo(sourceStatus);
        assertThat(run(repository, "show", ":file.txt")).isEqualTo(index);
        assertThat(SessionWorktreeGit.verify(plan, identity)).isEqualTo(identity);
    }

    // 【補足】prepare() の再実行（リトライ）は、利用者の編集やブランチ名の変更をリセットせず、同じ identity を返す。
    @Test
    void retryNeverResetsUserEditsOrRenamedBranch() throws Exception {
        Plan plan = plan("project", null);
        String identity = git.prepare(plan);
        run(target(plan), "branch", "-m", "renamed-work");
        Files.writeString(target(plan).resolve("file.txt"), "keep me\n");
        assertThat(git.prepare(plan)).isEqualTo(identity);
        assertThat(Files.readString(target(plan).resolve("file.txt"))).isEqualTo("keep me\n");
        assertThat(run(target(plan), "branch", "--show-current").strip()).isEqualTo("renamed-work");
        assertThat(SessionWorktreeGit.currentBranch(SessionWorktreeGit.verify(plan, identity))).isEqualTo("renamed-work");
    }

    // 【補足】初回チェックアウトが途中で中断された worktree を、再実行時に「完成品」として採用しないことを検証する。手順:
    //   1. 1 万ファイルのコミットを作り、--no-checkout で worktree を作ってから reset --hard でチェックアウトを開始
    //   2. 最初のファイルが現れたらプロセスを強制終了し、一部だけ展開された状態を作る
    //   3. prepare() は "checkout completion" で拒否、verify も拒否。利用者のファイルや展開済みファイルは削除しない
    @Test
    void interruptedInitialCheckoutIsNeverAdoptedOnReentry() throws Exception {
        Path bulk = Files.createDirectory(repository.resolve("bulk"));
        for (int i = 0; i < 10000; i++) {
            Files.writeString(bulk.resolve(String.format("%05d.txt", i)), "committed\n");
        }
        run(repository, "add", ".");
        run(repository, "commit", "--quiet", "-m", "many files");
        Plan plan = plan("project", null);
        Path container = Files.createDirectory(root.resolve(SessionWorktreeGit.CONTAINER));
        Files.write(container.resolve(plan.worktreeId() + ".json"), new ObjectMapper().writeValueAsBytes(plan));
        // Own the checkout directly: a failed worktree add removes its partial files.
        // チェックアウトを直接所有する。worktree add に失敗すると、作りかけのファイルが削除される。
        run(repository, "worktree", "add", "--no-checkout", "-b", plan.branch(),
                "--", target(plan).toString(), plan.baseCommit());
        Process checkout = new ProcessBuilder("git", "-c", "core.hooksPath=/dev/null", "-C", target(plan).toString(),
                "reset", "--hard", plan.baseCommit())
                .redirectErrorStream(true).redirectOutput(root.resolve("checkout.log").toFile()).start();
        List<ProcessHandle> descendants = List.of();
        try {
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10);
            while (checkout.isAlive() && !Files.exists(target(plan).resolve("bulk/00000.txt"))
                    && System.nanoTime() < deadline) {
                Thread.sleep(1);
            }
            descendants = checkout.descendants().toList();
        } finally {
            try {
                descendants.forEach(ProcessHandle::destroyForcibly);
                for (ProcessHandle child : descendants) {
                    child.onExit().get(5, TimeUnit.SECONDS);
                }
            } finally {
                checkout.destroyForcibly();
            }
            assertThat(checkout.waitFor(5, TimeUnit.SECONDS)).isTrue();
        }
        long checkedOut;
        try (var files = Files.list(target(plan).resolve("bulk"))) {
            checkedOut = files.count();
        }
        assertThat(checkedOut).isBetween(1L, 9999L);
        Files.writeString(target(plan).resolve("user.txt"), "preserve me\n");
        assertThatThrownBy(() -> git.prepare(plan)).isInstanceOf(ManagedAgentException.class)
                .hasMessageContaining("checkout completion");
        assertThatThrownBy(() -> SessionWorktreeGit.verify(plan, null)).isInstanceOf(ManagedAgentException.class);
        assertThat(Files.readString(target(plan).resolve("user.txt"))).isEqualTo("preserve me\n");
        try (var files = Files.list(target(plan).resolve("bulk"))) {
            assertThat(files.count()).isEqualTo(checkedOut);
        }
    }

    // 【補足】完了記録（.ready）が無い・壊れている場合は、チェックアウト自体が完成していても prepare/verify を拒否する。
    @Test
    void missingOrPartialCompletionRecordBlocksEvenACompletedCheckout() throws Exception {
        Plan plan = plan("project", null);
        String identity = git.prepare(plan);
        Path completion = root.resolve(SessionWorktreeGit.CONTAINER).resolve(plan.worktreeId() + ".ready");
        Files.delete(completion);
        assertThatThrownBy(() -> git.prepare(plan)).isInstanceOf(ManagedAgentException.class);
        Files.writeString(completion, "{");
        assertThatThrownBy(() -> SessionWorktreeGit.verify(plan, identity)).isInstanceOf(ManagedAgentException.class);
        assertThat(Files.readString(target(plan).resolve("file.txt"))).isEqualTo("committed\n");
    }

    // 【補足】別セッションの worktree は互いに独立し、それぞれ作成計画時点の基準コミットで固定される
    // （1 つ目は HEAD が進む前のコミット）。サブディレクトリ指定（project/src）も保たれ、ブランチ名も異なる。
    @Test
    void separateSessionsPreserveSubdirectoryAndFrozenBaseAfterHeadMoves() throws Exception {
        Plan first = plan("project/src", null);
        Files.writeString(repository.resolve("file.txt"), "new main\n");
        run(repository, "add", ".");
        run(repository, "commit", "-m", "advance");
        Plan second = plan("project", null);
        git.prepare(first);
        git.prepare(second);
        assertThat(Files.readString(target(first).resolve("file.txt"))).isEqualTo("committed\n");
        assertThat(Files.readString(target(second).resolve("file.txt"))).isEqualTo("new main\n");
        assertThat(Files.isDirectory(root.resolve(first.cwdRelative()))).isTrue();
        Files.writeString(target(first).resolve("file.txt"), "first\n");
        Files.writeString(target(second).resolve("file.txt"), "second\n");
        assertThat(Files.readString(repository.resolve("file.txt"))).isEqualTo("new main\n");
        assertThat(first.branch()).isNotEqualTo(second.branch());
    }

    // 【補足】コミット済みの作業は、worktree 削除後もブランチとして元リポジトリに残る。cleanup() は 2 回呼んでも安全（冪等）。
    @Test
    void cleanupRetainsCommittedBranchAndIsIdempotent() throws Exception {
        Plan plan = plan("project", null);
        String identity = git.prepare(plan);
        Files.writeString(target(plan).resolve("file.txt"), "result\n");
        run(target(plan), "add", ".");
        run(target(plan), "commit", "-m", "result");
        String result = run(target(plan), "rev-parse", "HEAD").strip();
        assertThat(git.cleanupBlocker(plan, identity)).isNull();
        git.cleanup(plan, identity);
        git.cleanup(plan, identity);
        assertThat(Files.exists(target(plan))).isFalse();
        assertThat(run(repository, "rev-parse", plan.branch()).strip()).isEqualTo(result);
        assertThat(run(repository, "show", plan.branch() + ":file.txt")).isEqualTo("result\n");
    }

    // 【補足】未追跡ファイルや、info/exclude で無視されたファイル（private.env 等）があれば削除を拒否する（worktree_dirty）。
    @Test
    void cleanupRefusesIgnoredAndUntrackedContents() throws Exception {
        Plan plan = plan("project", null);
        String identity = git.prepare(plan);
        Files.writeString(target(plan).resolve("untracked.txt"), "valuable\n");
        assertThat(git.cleanupBlocker(plan, identity)).isEqualTo("worktree_dirty");
        Files.delete(target(plan).resolve("untracked.txt"));
        Files.writeString(Path.of(plan.commonDirectory()).resolve("info/exclude"), "private.env\n");
        Files.writeString(target(plan).resolve("private.env"), "valuable\n");
        assertThat(git.cleanupBlocker(plan, identity)).isEqualTo("worktree_dirty");
        assertThatThrownBy(() -> git.cleanup(plan, identity)).isInstanceOf(ManagedAgentException.class);
        assertThat(Files.readString(target(plan).resolve("private.env"))).isEqualTo("valuable\n");
    }

    // 【補足】assume-unchanged / skip-worktree フラグで git status から隠された変更も検出し、worktree_index_flags で削除を拒否する。
    @Test
    void cleanupRefusesHiddenTrackedChanges() throws Exception {
        Plan plan = plan("project", null);
        String identity = git.prepare(plan);
        run(target(plan), "update-index", "--assume-unchanged", "file.txt");
        Files.writeString(target(plan).resolve("file.txt"), "hidden work\n");
        assertThat(run(target(plan), "status", "--porcelain=v1")).isEmpty();
        assertThat(git.cleanupBlocker(plan, identity)).isEqualTo("worktree_index_flags");
        assertThatThrownBy(() -> git.cleanup(plan, identity)).isInstanceOf(ManagedAgentException.class);
        assertThat(Files.readString(target(plan).resolve("file.txt"))).isEqualTo("hidden work\n");
        run(target(plan), "update-index", "--no-assume-unchanged", "file.txt");
        run(target(plan), "update-index", "--skip-worktree", "file.txt");
        assertThat(git.cleanupBlocker(plan, identity)).isEqualTo("worktree_index_flags");
    }

    // 【補足】detached HEAD 上のコミットはどの ref からも参照されないため削除で失われる。worktree_unretained_commit で拒否し、
    // タグを付けて参照を残せば削除可能になる。
    @Test
    void cleanupProtectsDetachedCommitWithoutRetainedRef() throws Exception {
        Plan plan = plan("project", null);
        String identity = git.prepare(plan);
        run(target(plan), "checkout", "--detach");
        Files.writeString(target(plan).resolve("file.txt"), "detached\n");
        run(target(plan), "add", ".");
        run(target(plan), "commit", "-m", "detached");
        assertThat(git.cleanupBlocker(plan, identity)).isEqualTo("worktree_unretained_commit");
        run(target(plan), "tag", "saved-result");
        assertThat(git.cleanupBlocker(plan, identity)).isNull();
    }

    // 【補足】既に同名のブランチがある場合は作成を拒否する（他人のブランチを乗っ取らない）。作成後にディレクトリが
    // 別物に置き換わった場合も、identity 不一致で verify と prepare を拒否する。
    @Test
    void replacedDirectoryAndForeignBranchAreNeverAdopted() throws Exception {
        Plan plan = plan("project", null);
        run(repository, "branch", plan.branch());
        assertThatThrownBy(() -> git.prepare(plan)).isInstanceOf(ManagedAgentException.class)
                .hasMessageContaining("already exists");
        assertThat(Files.exists(target(plan))).isFalse();
        Plan other = plan("project", null);
        String identity = git.prepare(other);
        Files.move(target(other), target(other).resolveSibling("saved-original"));
        Files.createDirectory(target(other));
        assertThatThrownBy(() -> SessionWorktreeGit.verify(other, identity)).isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> git.prepare(other)).isInstanceOf(ManagedAgentException.class);
    }

    // 【補足】元にしたチェックアウトがそれ自体リンクされた worktree でも、準備後にそれが削除されたら、作成済みの worktree は
    // 引き続き verify・削除できる。
    @Test
    void sourceLinkedCheckoutCanDisappearAfterPreparation() throws Exception {
        Path source = root.resolve("source-linked");
        run(repository, "worktree", "add", "--detach", source.toString());
        Plan plan = plan("source-linked", null);
        String identity = git.prepare(plan);
        run(repository, "worktree", "remove", source.toString());
        assertThat(SessionWorktreeGit.verify(plan, identity)).isEqualTo(identity);
        git.cleanup(plan, identity);
        assertThat(Files.exists(target(plan))).isFalse();
    }

    // 【補足】共通 Git ディレクトリ（.git 本体）がストレージ外にあるリンク worktree は拒否する（ストレージ外への書き込み防止）。
    // また基準 ref に指定サブディレクトリが存在しない場合も拒否する。
    @Test
    void rejectsCommonDirectoryOutsideStorageAndMissingBaseDirectory() throws Exception {
        Path smallStorage = Files.createDirectory(root.resolve("small-storage"));
        Path linked = smallStorage.resolve("linked");
        run(repository, "worktree", "add", "--detach", linked.toString());
        assertThatThrownBy(() -> git.source(smallStorage, "linked", null)).isInstanceOf(ChildWorkspaceException.class);
        run(repository, "checkout", "--orphan", "empty");
        run(repository, "rm", "-rf", ".");
        Files.writeString(repository.resolve("only.txt"), "empty\n");
        run(repository, "add", ".");
        run(repository, "commit", "-m", "empty");
        assertThatThrownBy(() -> git.source(root, "project/src", "empty")).isInstanceOf(RuntimeException.class);
    }

    // 【補足】ストレージのルート自体をリポジトリとする（旧来の）作成計画を作るヘルパー。
    private Plan storageRootPlan() throws Exception {
        String id = UUID.randomUUID().toString().replace("-", "");
        String directory = SessionWorktreeGit.CONTAINER + "/" + id;
        Path common = root.resolve(".git");
        return new Plan("tenant", "workspace", 1, "storage", ".", "config", 1, root.toString(),
                SessionWorktreeGit.identity(root), ".", ".", common.toString(), SessionWorktreeGit.identity(common),
                null, run(root, "rev-parse", "HEAD").strip(), id, directory, directory, "worktree-managed-" + id);
    }

    // 【補足】git.source() でリポジトリ情報を解決し、新しいランダム ID で作成計画を作るヘルパー。cwd がサブディレクトリなら
    // worktreeRoot の下に同じ相対位置（offset）を足した場所が作業ディレクトリになる。
    private Plan plan(String cwd, String ref) {
        var source = git.source(root, cwd, ref);
        String id = UUID.randomUUID().toString().replace("-", "");
        String directory = SessionWorktreeGit.CONTAINER + "/" + id;
        return new Plan("tenant", "workspace", 1, "storage", cwd, "config", 1, root.toString(),
                SessionWorktreeGit.identity(root), source.repositoryRelative(), source.offset(), source.commonDirectory(),
                source.commonIdentity(), ref, source.commit(), id, directory,
                ".".equals(source.offset()) ? directory : directory + "/" + source.offset(), "worktree-managed-" + id);
    }

    private Path target(Plan plan) {
        return root.resolve(plan.worktreeRoot());
    }

    // 【補足】git コマンドを実行して出力を返すヘルパー。コミット者情報を固定し、core.hooksPath=/dev/null で
    // 利用者環境の Git フックを無効化する。終了コード 0 でなければテスト失敗。
    private static String run(Path directory, String... args) throws Exception {
        List<String> command = new ArrayList<>(List.of("git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
                "-c", "core.hooksPath=/dev/null", "-C", directory.toString()));
        command.addAll(List.of(args));
        Process process = new ProcessBuilder(command).redirectErrorStream(true).start();
        assertThat(process.waitFor(10, TimeUnit.SECONDS)).isTrue();
        String output = new String(process.getInputStream().readAllBytes(), java.nio.charset.StandardCharsets.UTF_8);
        assertThat(process.exitValue()).as(output).isZero();
        return output;
    }
}
