package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.InvalidPathException;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;

// 【補足】このファイルの役割: 「ローカルディレクトリの取り込み」機能で、利用者が指定したサーバー上のディレクトリが
// 取り込み可能か検証し、一覧表示用のディレクトリ一覧を作るヘルパー。
// 主な利用元: WorkspaceCreationStore（取り込み作成・ディレクトリ一覧）、WorkspaceCreationRoots（取り込みルートの確認）。
// 安全のため、サーバーの非公開領域（状態ディレクトリ stateDirectory、作成ルート workspaceCreationRoot）の中や、
// それらを含む親ディレクトリは選べないようにしている（privateRoots）。
final class WorkspaceLocalDirectories {
    private final List<Path> privateRoots;

    WorkspaceLocalDirectories(ManagedAgentSettings properties) {
        var broker = properties.getRuntimeBroker();
        privateRoots = new ArrayList<>();
        for (String value : List.of(broker.getStateDirectory(), broker.getWorkspaceCreationRoot())) {
            if (!value.isBlank()) {
                privateRoots.add(Path.of(value).toAbsolutePath().normalize());
            }
        }
    }

    // 【補足】指定パスを検証して実パス（toRealPath）を返す。条件: 絶対パス、シンボリックリンクでない、制御文字なし、
    // 読み取り・実行可能なディレクトリ、パス中に予約名（.git / .qwen-child-workspaces）を含まない、非公開領域の外。
    // 満たさなければ 400 invalid_local_directory。
    Path project(String value) {
        try {
            Path requested = Path.of(value);
            if (!requested.isAbsolute() || Files.isSymbolicLink(requested)
                    || value.codePoints().anyMatch(Character::isISOControl)) {
                throw invalid();
            }
            Path path = requested.toRealPath();
            if (!Files.isDirectory(path) || !Files.isReadable(path) || !Files.isExecutable(path)) {
                throw invalid();
            }
            for (Path segment : path) {
                if (reserved(segment.toString())) {
                    throw invalid();
                }
            }
            requirePublic(path, false);
            return path;
        } catch (IOException | InvalidPathException error) {
            throw invalid();
        }
    }

    // 【補足】取り込んだプロジェクトに対するストレージのルートを決める。既定はプロジェクトの親ディレクトリ。
    // 祖先に .git を持つディレクトリ（Git リポジトリ）があれば、最も外側のリポジトリの親ディレクトリをルートにする。
    // 例: /home/u/repo/.git があり /home/u/repo/sub を取り込むと、ルートは /home/u（cwdRelative は repo/sub）。
    // 【推測】リポジトリ全体と、その横に作られる子ワークスペース等を同じストレージで扱うため。
    Path root(Path project) {
        Path root = project.getParent();
        for (Path ancestor = project; ancestor != null; ancestor = ancestor.getParent()) {
            if (Files.exists(ancestor.resolve(".git"), LinkOption.NOFOLLOW_LINKS)) {
                root = ancestor.getParent();
            }
        }
        if (root == null || root.getParent() == null || !Files.isWritable(root)) {
            throw invalid();
        }
        requireStorageRoot(root);
        return root;
    }

    // 【補足】ストレージのルートとして使う場合は、非公開領域の中だけでなく、非公開領域を含む親も拒否する。
    void requireStorageRoot(Path root) {
        requirePublic(root, true);
    }

    // 【補足】指定ディレクトリ（空ならホームディレクトリ）直下の、取り込み可能なサブディレクトリ一覧を返す。
    // 最大 1024 エントリを走査し、表示は 100 件まで（超えたら truncated=true）。
    WorkspaceCreationStore.DirectoryPage directories(String value) {
        Path directory = project(value.isBlank() ? System.getProperty("user.home") : value);
        List<WorkspaceCreationStore.Directory> children = new ArrayList<>();
        boolean truncated = false;
        try (var entries = Files.newDirectoryStream(directory)) {
            int scanned = 0;
            for (Path child : entries) {
                if (++scanned > 1024) {
                    truncated = true;
                    break;
                }
                if (Files.isDirectory(child, LinkOption.NOFOLLOW_LINKS)) {
                    try {
                        Path path = project(child.toString());
                        if (children.size() == 100) {
                            truncated = true;
                            break;
                        }
                        children.add(new WorkspaceCreationStore.Directory(path.getFileName().toString(),
                                directory.relativize(path).toString()));
                    } catch (ManagedAgentException unavailable) {
                        // Inaccessible and private children are not browse targets.
                        // アクセスできない子ディレクトリや非公開の子ディレクトリは閲覧対象に含めない。
                    }
                }
            }
        } catch (IOException error) {
            throw invalid();
        }
        children.sort(Comparator.comparing(WorkspaceCreationStore.Directory::name));
        return new WorkspaceCreationStore.DirectoryPage(directory.toString(), ".", children, truncated);
    }

    // 【補足】path が非公開領域の配下なら拒否。importing=true のときは、path が非公開領域を含む（親である）場合も拒否する。
    private void requirePublic(Path path, boolean importing) {
        for (Path configured : privateRoots) {
            try {
                Path root = Files.exists(configured) ? configured.toRealPath() : configured;
                if (path.startsWith(root) || importing && root.startsWith(path)) {
                    throw invalid();
                }
            } catch (IOException error) {
                throw invalid();
            }
        }
    }

    private static boolean reserved(String name) {
        return ".git".equals(name) || ".qwen-child-workspaces".equals(name);
    }

    private static ManagedAgentException invalid() {
        return new ManagedAgentException(400, "invalid_local_directory",
                "Select an accessible local project directory outside private Runtime state.");
    }
}
