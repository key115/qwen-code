package com.alibaba.qwen.code.managedagent.adapters.workspace;

import com.alibaba.qwen.code.managedagent.contracts.workspace.ChildWorkspaceException;
import com.alibaba.qwen.code.managedagent.contracts.workspace.SessionWorktreeOperations;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore.Plan;
import com.alibaba.qwen.code.runtimebroker.host.MacOsHostIdentity;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;

import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.nio.file.attribute.BasicFileAttributes;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.function.BooleanSupplier;
import java.util.function.Supplier;

// 【補足】このファイルの役割: セッション専用の Git worktree（`git worktree add` で作る、同じリポジトリの
// 別作業ディレクトリ）を、ストレージのルート直下の .qwen-managed-worktrees/ に作成・検証・削除する。
// 生成元: server/.../config/ManagedAgentConfiguration（ChildWorktreeGit を包んで Bean 化）。
// 利用元: control-plane/.../workspace/SessionWorktreeService。
// 安全性のための主な仕組み:
//   - 所有記録（marker: <worktreeId>.json）に計画（Plan）を保存し、後続の操作で一致を確認する
//   - 作成完了記録（completion: <worktreeId>.ready）に、worktree・.git ファイル・gitdir の
//     ファイル識別情報（inode と作成時刻など）を保存し、差し替え（別ディレクトリへのすり替え）を検出する
//   - シンボリックリンクや実パスと異なるパスは拒否する
//   - 未コミットの変更や進行中の Git 操作がある worktree は削除しない
// エラーはすべて 409（ManagedAgentException）で、code で原因を区別する。
public final class SessionWorktreeGit implements SessionWorktreeOperations {
    // 【補足】セッション worktree を置くディレクトリ名（ストレージのルート直下）。
    public static final String CONTAINER = ".qwen-managed-worktrees";
    private static final ObjectMapper JSON = new ObjectMapper()
            .enable(DeserializationFeature.USE_LONG_FOR_INTS);
    private final ChildWorktreeGit git;

    public SessionWorktreeGit(ChildWorktreeGit git) {
        this.git = git;
        git.requireSupportedVersion();
    }

    // 【補足】worktree の作成元を調べて Source として返す。cwd はルートからの相対パス、
    // baseRef は分岐元（省略時 HEAD）。次を検証する:
    //   1. cwd が .qwen-managed-worktrees 内でない（worktree から worktree を作らない）
    //   2. ref がオプション扱い（"-" 始まり）や範囲指定（".."）・特殊記号を含まない（コマンドインジェクション対策）
    //   3. ref がコミットに解決でき、SHA-1（40 桁）または SHA-256（64 桁）のハッシュになる
    //   4. 選んだサブディレクトリ（offset）がそのコミットに存在する
    //   5. サブモジュール（mode 160000）を含まない（未対応）
    // ブランチ一覧は最大 200 件まで返す（UI での選択用）。
    public Source source(Path root, String cwd, String baseRef) {
        if (cwd.split("/")[0].equals(CONTAINER)) {
            throw error("worktree_source_private", "Select the original project directory.");
        }
        String ref = baseRef == null ? "HEAD" : baseRef;
        if (ref.isBlank() || ref.length() > 1024 || ref.startsWith("-") || ref.contains("..")
                || ref.codePoints().anyMatch(value -> Character.isISOControl(value) || "~^:@{\\".indexOf(value) >= 0)) {
            throw error("worktree_invalid_ref", "Choose an existing local branch, tag or commit.");
        }
        var layout = sourceLayout(root, cwd);
        requireSeparateRepository(root, layout.repositoryRelative());
        var repository = git.sessionOpen(root, layout.repositoryRelative());
        String commit;
        try {
            commit = command(repository.top(), root, "rev-parse", "--verify", "--end-of-options", ref + "^{commit}").strip();
        } catch (ChildWorkspaceException exception) {
            throw error("worktree_invalid_ref", "Choose an existing local branch, tag or commit.");
        }
        if (!commit.matches("[a-f0-9]{40}|[a-f0-9]{64}")) {
            throw error("worktree_invalid_ref", "The selected ref is not a commit.");
        }
        if (!".".equals(layout.offset())
                && !"tree".equals(command(repository.top(), root, "cat-file", "-t", commit + ":" + layout.offset()).strip())) {
            throw error("worktree_directory_missing", "The selected directory does not exist at that commit.");
        }
        if (command(repository.top(), root, "ls-tree", "-r", commit).lines().anyMatch(line -> line.startsWith("160000 "))) {
            throw error("worktree_submodule_unsupported", "Session worktrees do not support submodules yet.");
        }
        List<String> branches = command(repository.top(), root, "for-each-ref", "--format=%(refname:short)", "refs/heads")
                .lines().limit(200).toList();
        return new Source(layout.repositoryRelative(), layout.offset(), repository.commonDir().toString(),
                identity(repository.commonDir()), commit, branches);
    }

    public String currentBranch(Path root, String cwd) {
        if (cwd.split("/")[0].equals(CONTAINER)) {
            throw error("worktree_source_private", "Select the original project directory.");
        }
        var layout = sourceLayout(root, cwd);
        var repository = git.sessionOpen(root, layout.repositoryRelative());
        String branch = command(repository.top(), root, "branch", "--show-current").strip();
        return branch.isEmpty() ? "HEAD" : branch;
    }

    private ChildWorktreeGit.Layout sourceLayout(Path root, String cwd) {
        try {
            return git.sessionLayout(root, cwd);
        } catch (ChildWorkspaceException exception) {
            if (exception.getMessage().contains("not in a Git repository")) {
                throw error("worktree_not_git", "Select a Git project directory.");
            }
            throw exception;
        }
    }

    // 【補足】計画（Plan）どおりに worktree を作成する。途中で落ちても再実行できる（冪等な）手順:
    //   1. ルートと共通 Git ディレクトリの識別情報が計画時と同じか確認
    //   2. .qwen-managed-worktrees/ を作成し、marker（所有記録）がなければ書く。
    //      ただし marker がないのに作成先がすでに存在すれば、他人のディレクトリなので触らずにエラー
    //   3. 作成先がなければ、ブランチが未使用であることを確認して `git worktree add -b <branch>` を実行し、
    //      completion（識別情報）を書く。completion があるのに作成先がない場合は異常としてエラー
    //   4. 最後に verify() で識別情報が completion と一致することを確認し、その識別情報を返す
    public String prepare(Plan plan) {
        Path root = Path.of(plan.root());
        requireRoot(plan);
        requireSeparateRepository(root, plan.repositoryRelative());
        Path container = root.resolve(CONTAINER);
        try {
            if (!Files.exists(container, LinkOption.NOFOLLOW_LINKS)) {
                Files.createDirectory(container);
            }
            requireDirectory(container);
            Path marker = marker(plan);
            Path target = root.resolve(plan.worktreeRoot());
            byte[] expected = JSON.writeValueAsBytes(plan);
            if (!Files.exists(marker, LinkOption.NOFOLLOW_LINKS)) {
                if (Files.exists(target, LinkOption.NOFOLLOW_LINKS)) {
                    throw error("worktree_path_conflict", "The allocated directory already exists and was preserved.");
                }
                writeRecord(marker, expected);
            }
            requireMarker(plan);
            if (!Files.exists(target, LinkOption.NOFOLLOW_LINKS)) {
                if (Files.exists(completion(plan), LinkOption.NOFOLLOW_LINKS)) {
                    throw error("worktree_identity_conflict", "The completed worktree is missing; its record was preserved.");
                }
                var repository = git.sessionOpen(root, plan.repositoryRelative());
                if (!repository.commonDir().toString().equals(plan.commonDirectory())) {
                    throw error("worktree_identity_conflict", "The source Git repository changed.");
                }
                String existing = command(repository.top(), root, "for-each-ref", "--format=%(refname)", "refs/heads/" + plan.branch());
                if (!existing.isBlank()) {
                    throw error("worktree_branch_conflict", "The allocated branch already exists; its contents were preserved.");
                }
                command(repository.top(), root, "worktree", "add", "-b", plan.branch(), "--", target.toString(), plan.baseCommit());
                requireDirectory(root.resolve(plan.cwdRelative()));
                writeRecord(completion(plan), captureIdentity(plan, null).getBytes(StandardCharsets.UTF_8));
            }
            requireDirectory(root.resolve(plan.cwdRelative()));
            return verify(plan, null);
        } catch (IOException exception) {
            throw error("worktree_identity_conflict", "The worktree ownership record is unavailable.");
        }
    }

    // 【補足】worktree を削除してはいけない理由があればそのコードを返す（なければ null）。
    // 利用者の作業を失わないため、次のいずれかに当たれば削除しない:
    //   - Git 操作が進行中（index.lock、マージ・リベース・cherry-pick 中など）→ worktree_git_busy
    //   - skip-worktree / assume-unchanged フラグ付きファイルがある → worktree_index_flags
    //     （ls-files -v で 'S' や小文字の状態表示になるもの。変更が status に出ないため）
    //   - 未コミット・未追跡・無視ファイルを含む変更がある → worktree_dirty
    //   - サブモジュールや入れ子の .git がある
    //   - HEAD のコミットがどのブランチ・タグ・リモートからも到達できない → worktree_unretained_commit
    //     （削除するとそのコミットが失われるため）
    public String cleanupBlocker(Plan plan, String savedIdentity) {
        if (absent(plan)) {
            return null;
        }
        verify(plan, savedIdentity);
        Path root = Path.of(plan.root());
        Path target = root.resolve(plan.worktreeRoot());
        var repository = git.sessionOpen(root, plan.worktreeRoot());
        for (String name : List.of("index.lock", "HEAD.lock", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD",
                "BISECT_LOG", "rebase-merge", "rebase-apply", "sequencer")) {
            if (Files.exists(repository.gitDir().resolve(name), LinkOption.NOFOLLOW_LINKS)) {
                return "worktree_git_busy";
            }
        }
        for (String file : command(target, root, "ls-files", "-v", "-z").split("\0")) {
            if (!file.isEmpty() && (file.charAt(0) == 'S' || Character.isLowerCase(file.charAt(0)))) {
                return "worktree_index_flags";
            }
        }
        if (!command(target, root, "status", "--porcelain=v1", "--untracked-files=all", "--ignored=matching").isEmpty()) {
            return "worktree_dirty";
        }
        if (command(target, root, "ls-files", "--stage").lines().anyMatch(line -> line.startsWith("160000 "))) {
            return "worktree_submodule_unsupported";
        }
        try (var paths = Files.walk(target)) {
            if (paths.anyMatch(path -> !path.equals(target.resolve(".git")) && path.getFileName().toString().equals(".git"))) {
                return "worktree_nested_repository";
            }
        } catch (IOException exception) {
            return "worktree_identity_conflict";
        }
        if (command(target, root, "for-each-ref", "--contains=HEAD", "--format=%(refname)",
                "refs/heads", "refs/tags", "refs/remotes").isBlank()) {
            return "worktree_unretained_commit";
        }
        return null;
    }

    // 【補足】削除を妨げる理由がなければ `git worktree remove` で worktree を削除する。既にない場合は何もしない。
    public void cleanup(Plan plan, String savedIdentity) {
        String blocker = cleanupBlocker(plan, savedIdentity);
        if (blocker != null) {
            throw error(blocker, "The worktree cannot be cleaned while it contains protected work or Git activity.");
        }
        if (absent(plan)) {
            return;
        }
        Path root = Path.of(plan.root());
        command(Path.of(plan.commonDirectory()), root, "--git-dir=" + plan.commonDirectory(),
                "worktree", "remove", "--", root.resolve(plan.worktreeRoot()).toString());
    }

    // 【補足】現在の worktree の識別情報を取得し、completion（作成完了時の記録）と一致することを確認して返す。
    public static String verify(Plan plan, String savedIdentity) {
        String actual = captureIdentity(plan, savedIdentity);
        try {
            if (!JSON.readTree(actual).equals(JSON.readTree(regularText(completion(plan))))) {
                throw new IOException("Checkout completion identity changed");
            }
            return actual;
        } catch (IOException exception) {
            throw error("worktree_identity_conflict", "Initial checkout completion cannot be verified; the directory was preserved.");
        }
    }

    // 【補足】ルート・marker を確認した上で Git の識別情報を取得する。savedIdentity（DB に保存済みの値）が
    // 渡されればそれと一致することも確認する。
    private static String captureIdentity(Plan plan, String savedIdentity) {
        requireRoot(plan);
        requireMarker(plan);
        try {
            JsonNode expected = savedIdentity == null
                    ? Files.exists(completion(plan), LinkOption.NOFOLLOW_LINKS)
                            ? JSON.readTree(regularText(completion(plan))) : null
                    : JSON.readTree(savedIdentity);
            String actual = captureGitIdentity(plan, expected);
            if (savedIdentity != null && !JSON.readTree(actual).equals(expected)) {
                throw new IOException("Worktree identity changed");
            }
            return actual;
        } catch (IOException exception) {
            throw error("worktree_identity_conflict", "The original worktree identity is unavailable.");
        }
    }

    // 【補足】worktree の Git 登録が正しいかを確認し、識別情報を JSON 文字列で返す。
    // worktree の .git は "gitdir: <パス>" と書かれたファイルで、本体リポジトリの .git/worktrees/<名前> を指す。
    // 次の 3 方向の参照が整合していることを確認する（どれかが差し替えられていれば不一致になる）:
    //   1. worktree/.git → gitdir
    //   2. gitdir/commondir → 共通 Git ディレクトリ（計画時と同じであること）、かつ gitdir がその worktrees/ 直下
    //   3. gitdir/gitdir → worktree/.git（逆向き参照）
    private static String captureGitIdentity(Plan plan, JsonNode expected) {
        Path root = Path.of(plan.root());
        Path target = root.resolve(plan.worktreeRoot());
        try {
            requireDirectory(target);
            Path gitfile = target.resolve(".git");
            String pointer = regularText(gitfile);
            if (!pointer.startsWith("gitdir: ")) {
                throw new IOException("Invalid gitfile");
            }
            Path gitdir = target.resolve(pointer.substring(8).strip()).normalize().toRealPath();
            Path common = gitdir.resolve(regularText(gitdir.resolve("commondir")).strip()).normalize().toRealPath();
            if (!common.toString().equals(plan.commonDirectory()) || !gitdir.getParent().equals(common.resolve("worktrees"))
                    || !gitdir.resolve(regularText(gitdir.resolve("gitdir")).strip()).normalize().toRealPath().equals(gitfile.toRealPath())) {
                throw new IOException("Git registration changed");
            }
            return JSON.writeValueAsString(Map.of("target", identity(target, expected, "target"),
                    "gitfile", identity(gitfile, expected, "gitfile"), "gitdir", gitdir.toString(),
                    "gitdirIdentity", identity(gitdir, expected, "gitdirIdentity")));
        } catch (IOException exception) {
            throw error("worktree_identity_conflict", "The original worktree is missing or its Git identity changed.");
        }
    }

    // 【補足】ストレージのルートと共通 Git ディレクトリが、計画時と同じ実体（識別情報）であることを要求する。
    public static void requireRoot(Plan plan) {
        if (!identity(Path.of(plan.root()), plan.rootIdentity()).equals(plan.rootIdentity())
                || !identity(Path.of(plan.commonDirectory()), plan.commonIdentity()).equals(plan.commonIdentity())) {
            throw error("worktree_identity_conflict", "The original storage or Git directory changed.");
        }
    }

    // 【補足】検証済み識別情報の gitdir にある HEAD ファイルを直接読み、現在のブランチ名を返す
    // （detached HEAD なら "HEAD"）。git コマンドを起動せずに済ませる。
    public static String currentBranch(String verifiedIdentity) {
        try {
            String head = regularText(Path.of(JSON.readTree(verifiedIdentity).get("gitdir").asText()).resolve("HEAD")).strip();
            return head.startsWith("ref: refs/heads/") ? head.substring("ref: refs/heads/".length()) : "HEAD";
        } catch (IOException exception) {
            throw error("worktree_identity_conflict", "The worktree HEAD cannot be read.");
        }
    }

    public static String identity(Path path) {
        return identity(path, (String) null);
    }

    private static String identity(Path path, JsonNode expected, String field) {
        return identity(path, expected == null ? null : expected.path(field).asText());
    }

    // 【補足】パスのファイル識別情報を作る。シンボリックリンクや、実パス（toRealPath）と異なるパスは拒否する。
    // macOS ではボリューム UUID を含む形式（MacOsHostIdentity.fileIdentity。"macos-volume/1:" で始まる）、
    // それ以外では fileKey（Linux なら (dev=..,ino=..)）と作成時刻を連結した形式。
    // macOS でも、比較対象が旧形式 "(dev=" なら旧形式で作る（アップグレード前の記録と比較するため）。
    private static String identity(Path path, String expected) {
        try {
            BasicFileAttributes stat = Files.readAttributes(path, BasicFileAttributes.class, LinkOption.NOFOLLOW_LINKS);
            if (stat.isSymbolicLink() || !path.toRealPath().equals(path) || stat.fileKey() == null) {
                throw new IOException("Unverified path");
            }
            return "Mac OS X".equals(System.getProperty("os.name"))
                    && (expected == null || !expected.startsWith("(dev="))
                            ? MacOsHostIdentity.fileIdentity(path) : stat.fileKey() + ":" + stat.creationTime();
        } catch (IOException exception) {
            throw error("worktree_identity_conflict", "The original filesystem identity is unavailable.");
        }
    }

    // 【補足】macOS 専用のオフライン再証明（re-attestation）。旧形式の識別情報（dev,ino 形式。dev 番号は
    // 再起動等で変わりうる）で記録された worktree を、ボリューム UUID を含む新形式へ移行する。
    // 保守用コマンド server/.../maintenance/WorkspaceIdentityReattestationMain から使われる。
    // 手順: marker・ルート・共通ディレクトリ・completion・各アンカーが旧記録と一致することを確認し、
    // 新形式の識別情報で更新した計画（plan）と識別情報（identity）を返す。
    public static Map<String, String> reattest(Plan plan, String savedIdentity, String volumeUuid) {
        if (!"Mac OS X".equals(System.getProperty("os.name")) || !volumeUuid.matches("[0-9a-f]{32}")) {
            throw error("worktree_identity_conflict", "Offline re-attestation requires a verified macOS volume.");
        }
        requireMarker(plan);
        requireLegacyAnchor(Path.of(plan.root()), plan.rootIdentity(), volumeUuid);
        requireLegacyAnchor(Path.of(plan.commonDirectory()), plan.commonIdentity(), volumeUuid);
        try {
            JsonNode saved = JSON.readTree(savedIdentity);
            if (!saved.equals(JSON.readTree(regularText(completion(plan))))) {
                throw new IOException("Original checkout completion changed");
            }
            var fields = new TreeMap<String, String>();
            JSON.readTree(captureGitIdentity(plan, null)).properties().forEach(entry -> fields.put(entry.getKey(), entry.getValue().asText()));
            String actual = JSON.writeValueAsString(fields);
            JsonNode current = JSON.readTree(actual);
            if (!saved.path("gitdir").equals(current.path("gitdir"))) {
                throw new IOException("Original Git registration changed");
            }
            Path target = Path.of(plan.root()).resolve(plan.worktreeRoot());
            // A PREPARING checkout interrupted across the upgrade keeps its legacy
            // plan but already captured a stable completion; verify those anchors
            // in place instead of requiring the legacy shape.
            //
            // 日本語
            // アップグレードをまたいで中断した PREPARING の
            // チェックアウトは旧形式の計画を保つが、安定した完了情報は取得済みである。
            // 旧形式の構造を必須にせず、その場所にある基準情報を検証する。
            requireAttestedAnchor(target, saved.path("target").asText(), volumeUuid);
            requireAttestedAnchor(target.resolve(".git"), saved.path("gitfile").asText(), volumeUuid);
            requireAttestedAnchor(Path.of(saved.path("gitdir").asText()), saved.path("gitdirIdentity").asText(), volumeUuid);
            var upgraded = JSON.valueToTree(plan);
            ((ObjectNode) upgraded)
                    .put("rootIdentity", identity(Path.of(plan.root())))
                    .put("commonIdentity", identity(Path.of(plan.commonDirectory())));
            boolean stableCompletion = saved.path("target").asText().startsWith("macos-volume/1:")
                    && saved.path("gitfile").asText().startsWith("macos-volume/1:")
                    && saved.path("gitdirIdentity").asText().startsWith("macos-volume/1:");
            return Map.of("plan", JSON.writeValueAsString(upgraded), "identity", stableCompletion ? savedIdentity : actual);
        } catch (IOException exception) {
            throw error("worktree_identity_conflict", "The original worktree cannot be re-attested.");
        }
    }

    private static void requireAttestedAnchor(Path path, String saved, String volumeUuid) {
        if (saved.startsWith("macos-volume/1:")) {
            if (!saved.startsWith("macos-volume/1:" + volumeUuid + ":") || !saved.equals(identity(path))) {
                throw error("worktree_identity_conflict", "An original inode, creation time or attested volume changed.");
            }
            return;
        }
        requireLegacyAnchor(path, saved, volumeUuid);
    }

    // 【補足】旧形式 "(dev=<16進>,ino=<数値>):<作成時刻>" の記録と現在の値を、dev 番号部分を無視して比較し、
    // さらに現在のパスが指定ボリューム上にあることを確認する。
    private static void requireLegacyAnchor(Path path, String saved, String volumeUuid) {
        String legacy = identity(path, "(dev=");
        if (!saved.matches("\\(dev=[0-9a-f]+,ino=[0-9]+\\):.+")
                || !saved.replaceFirst("^\\(dev=[0-9a-f]+,", "(dev=,")
                        .equals(legacy.replaceFirst("^\\(dev=[0-9a-f]+,", "(dev=,"))
                || !identity(path).startsWith("macos-volume/1:" + volumeUuid + ":")) {
            throw error("worktree_identity_conflict", "An original inode, creation time or attested volume changed.");
        }
    }

    private static void requireDirectory(Path path) throws IOException {
        if (!Files.isDirectory(path, LinkOption.NOFOLLOW_LINKS) || !path.toRealPath().equals(path)) {
            throw new IOException("Not a real directory");
        }
    }

    // 【補足】リポジトリがストレージのルートそのものだと、.qwen-managed-worktrees/ がリポジトリ内に
    // できてしまうため拒否する（ルートより下のプロジェクトを選ばせる）。
    private static void requireSeparateRepository(Path root, String repositoryRelative) {
        if (root.resolve(repositoryRelative).normalize().equals(root)) {
            throw error("worktree_layout_unsupported", "Select a project below the storage root so Session worktrees stay outside its repository.");
        }
    }

    private static Path marker(Plan plan) {
        return Path.of(plan.root()).resolve(CONTAINER).resolve(plan.worktreeId() + ".json");
    }

    private static Path completion(Plan plan) {
        return Path.of(plan.root()).resolve(CONTAINER).resolve(plan.worktreeId() + ".ready");
    }

    // 【補足】新規作成のみ（CREATE_NEW。既存なら失敗）で書き込み、force(true) でディスクに確実に書き出す。
    private static void writeRecord(Path path, byte[] content) throws IOException {
        try (FileChannel channel = FileChannel.open(path, StandardOpenOption.CREATE_NEW, StandardOpenOption.WRITE)) {
            ByteBuffer bytes = ByteBuffer.wrap(content);
            while (bytes.hasRemaining()) {
                channel.write(bytes);
            }
            channel.force(true);
        }
    }

    // 【補足】worktree が存在しない（削除済み・未作成）なら true。ディレクトリはないのに Git の
    // worktree 登録だけが残っている中途半端な状態はエラーにする。
    private boolean absent(Plan plan) {
        requireRoot(plan);
        Path target = Path.of(plan.root()).resolve(plan.worktreeRoot());
        if (Files.exists(target, LinkOption.NOFOLLOW_LINKS)) {
            return false;
        }
        if (Files.exists(marker(plan), LinkOption.NOFOLLOW_LINKS)) {
            requireMarker(plan);
        }
        String registered = command(Path.of(plan.commonDirectory()), Path.of(plan.root()),
                "--git-dir=" + plan.commonDirectory(), "worktree", "list", "--porcelain", "-z");
        if (List.of(registered.split("\u0000")).contains("worktree " + target)) {
            throw error("worktree_registration_incomplete", "The missing worktree still has a Git registration.");
        }
        return true;
    }

    private static void requireMarker(Plan plan) {
        try {
            if (!JSON.readTree(regularText(marker(plan))).equals(JSON.valueToTree(plan))) {
                throw new IOException("Owner changed");
            }
        } catch (IOException exception) {
            throw error("worktree_identity_conflict", "The worktree ownership record changed.");
        }
    }

    // 【補足】64KiB 以下の通常ファイル（リンクはたどらない）だけを文字列として読む。
    private static String regularText(Path path) throws IOException {
        if (!Files.isRegularFile(path, LinkOption.NOFOLLOW_LINKS) || Files.size(path) > 64 * 1024) {
            throw new IOException("Not a small regular file");
        }
        return Files.readString(path);
    }

    private String command(Path directory, Path root, String... args) {
        return new String(git.sessionCommand(directory, root, List.of(args)), StandardCharsets.UTF_8);
    }

    public static ManagedAgentException error(String code, String message) {
        return new ManagedAgentException(409, code, message);
    }

    @Override
    public void close() {
        git.close();
    }
    // 【補足】live が true の間だけ work を実行させる（ChildWorktreeGit に委譲）。
    public <T> T runWhileLive(BooleanSupplier live, Supplier<T> work) { return git.runWhileLive(live, work); }
}
