package com.alibaba.qwen.code.managedagent.preflight;

import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.FileSystemLoopException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.BasicFileAttributes;
import java.nio.file.attribute.PosixFileAttributes;
import java.nio.file.attribute.PosixFilePermission;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Deque;
import java.util.List;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.TimeUnit;
import java.util.stream.Collectors;

/**
 * The account the server runs as. Preflight often runs as root, which can
 * read every file, so it checks file access for this account from the
 * owners and modes instead, unless the account is root too. ACLs are not
 * consulted. Where this process cannot look along a path, the check throws
 * AccessDeniedException, as it cannot tell what the account may do there.
 *
 * 日本語
 * サーバーの実行アカウント。事前チェックは全ファイルを読める root で実行されることが多いため、
 * サービスも root の場合を除き、ファイルの所有者とモードビットからサービスアカウントの
 * アクセス可否を判定する。ACL は参照しない。このプロセスの権限でパスをたどれない場合、
 * サービスアカウントに何が可能かも判定できないため AccessDeniedException を送出する。
 */
final class ServiceAccount {
    private static final long LOOKUP_TIMEOUT_SECONDS = 5;
    // Linux's limit on symbolic links followed in one path lookup.
    //
    // 日本語
    // Linux が 1 回のパス解決でたどれるシンボリックリンクの上限。
    static final int MAX_SYMBOLIC_LINKS = 40;
    // The uid the kernel lets read any file and enter any directory, whatever
    // their modes, by whatever name.
    //
    // 日本語
    // アカウント名やモードビットにかかわらず、
    // カーネルが全ファイルの読み取りと全ディレクトリへの進入を許す UID。
    private static final long SUPERUSER = 0;

    private final String name;
    private final long uid;
    private final Set<String> groups;

    ServiceAccount(String name, long uid, Set<String> groups) {
        this.name = name;
        this.uid = uid;
        this.groups = Set.copyOf(groups);
    }

    /**
     * Looks the account's uid and groups up with `id`, or returns empty when
     * no such user exists. Throws when `id` cannot run.
     *
     * 日本語
     * `id` でアカウントの UID とグループを調べる。ユーザーが存在しない場合は空を返す。`id` 自体を実行できない場合は例外を送出する。
     */
    static Optional<ServiceAccount> lookup(String name) throws IOException {
        // One process, so a test can stand in for it: the uid, then the
        // groups, each on a line, and nothing where the user is missing.
        //
        // 日本語
        // テストで差し替えられるよう 1 プロセスで実行する。UID とグループを
        // この順で 1 行ずつ出力し、ユーザーが存在しなければ何も出さない。
        return lookup(List.of("sh", "-c", "id -u -- \"$1\" && id -Gn -- \"$1\"", "sh", name),
                name);
    }

    static Optional<ServiceAccount> lookup(List<String> command, String name) throws IOException {
        Process process = new ProcessBuilder(command)
                .redirectError(ProcessBuilder.Redirect.DISCARD)
                .start();
        // The output is two short lines, so the pipe holds it until the wait ends.
        //
        // 日本語
        // 出力は短い 2 行なので、待機が終わるまでパイプに収まる。
        try {
            if (!process.waitFor(LOOKUP_TIMEOUT_SECONDS, TimeUnit.SECONDS)) {
                process.destroyForcibly();
                throw new IOException("id did not finish");
            }
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            process.destroyForcibly();
            throw new IOException("interrupted while running id", interrupted);
        }
        String output;
        try (InputStream stdout = process.getInputStream()) {
            output = new String(stdout.readAllBytes(), StandardCharsets.UTF_8).strip();
        }
        // `id` exits 1 both for a missing user and for a group without a name.
        // Only a missing user prints nothing, as `id -u` fails first; a
        // nameless group prints its number, which is also how the file
        // attributes name it. The shell exits 127 where it finds no `id`.
        //
        // 日本語
        // `id` はユーザーが存在しない場合も、名前のないグループがある場合も終了コード
        // 1 を返す。何も出力しないのは、先に `id -u` が失敗するユーザー不在の
        // 場合だけである。名前のないグループは数値で出力され、ファイル属性でも同じ値で
        // 表される。`id` が見つからない場合、シェルは 127 で終了する。
        if (output.isEmpty()) {
            if (process.exitValue() != 1) {
                throw new IOException("id did not run: exit status " + process.exitValue());
            }
            return Optional.empty();
        }
        String[] lines = output.split("\\R", 2);
        long uid;
        try {
            uid = Long.parseLong(lines[0].strip());
        } catch (NumberFormatException notUid) {
            throw new IOException("id printed no uid for " + name, notUid);
        }
        if (lines.length < 2 || lines[1].isBlank()) {
            throw new IOException("id printed no groups for " + name);
        }
        return Optional.of(new ServiceAccount(name, uid,
                Arrays.stream(lines[1].strip().split("\\s+")).collect(Collectors.toSet())));
    }

    String name() {
        return name;
    }

    Set<String> groups() {
        return groups;
    }

    /** Whether the account is root, by its uid. （UID に基づき、そのアカウントが root かどうかを判定する。） */
    boolean superuser() {
        return uid == SUPERUSER;
    }

    /**
     * Whether the account can read the file. It must enter every directory
     * the kernel looks a name up in while it resolves the path: those on the
     * way to a symbolic link as well as those on the link's target.
     *
     * 日本語
     * アカウントがファイルを読めるかを判定する。カーネルがパスの解決中に名前を調べる各ディレクトリに
     * 進入できる必要がある。途中のシンボリックリンクまでの経路と、リンク先の経路の両方を確認する。
     */
    boolean canRead(Path file) throws IOException {
        return can(file, true);
    }

    /**
     * Whether the account can enter the directory, to look a name up in it,
     * as it must to read a file there.
     *
     * 日本語
     * そのアカウントがディレクトリに入り、中の名前を照会できるかどうか。ディレクトリ内のファイルを読むにはこの権限が必要である。
     */
    boolean canEnter(Path directory) throws IOException {
        return can(directory, false);
    }

    private boolean can(Path file, boolean read) throws IOException {
        if (superuser()) {
            // Root may wherever the file is; where it is not, nor may root.
            // Where this process cannot look, it cannot tell which, and the
            // AccessDeniedException says so: the kernel answers a missing
            // file behind a directory it may not enter with that too, and
            // so may a file system that denies root as well.
            //
            // 日本語
            // ファイルが存在すれば root はアクセスできるが、存在しなければ
            // root でもアクセスできない。このプロセスの権限で照会できなければどちらかを
            // 区別できず、AccessDeniedException でそれを示す。
            // 進入できないディレクトリ内のファイルは、存在しなくてもカーネルが同じ応答を返す。
            // root を拒否するファイルシステムでもその応答になり得る。
            Files.readAttributes(file, BasicFileAttributes.class);
            return true;
        }
        Path absolute = file.toAbsolutePath();
        Path current = Objects.requireNonNull(absolute.getRoot(), "an absolute path has a root");
        Deque<Path> names = new ArrayDeque<>();
        absolute.forEach(names::addLast);
        int links = 0;
        while (!names.isEmpty()) {
            Path name = names.removeFirst();
            if (!allows(Files.readAttributes(current, PosixFileAttributes.class), false)) {
                return false;
            }
            if (name.toString().equals(".")) {
                continue;
            }
            if (name.toString().equals("..")) {
                // The current directory is already resolved, so this is its real parent.
                //
                // 日本語
                // 現在のディレクトリはすでに解決済みなので、これは実際の親ディレクトリである。
                current = current.getParent() == null ? current : current.getParent();
                continue;
            }
            Path next = current.resolve(name);
            if (!Files.isSymbolicLink(next)) {
                current = next;
                continue;
            }
            if (++links > MAX_SYMBOLIC_LINKS) {
                throw new FileSystemLoopException(file.toString());
            }
            Path target = Files.readSymbolicLink(next);
            if (target.isAbsolute()) {
                current = Objects.requireNonNull(target.getRoot(), "an absolute path has a root");
            }
            List<Path> targetNames = new ArrayList<>();
            target.forEach(targetNames::add);
            for (int index = targetNames.size() - 1; index >= 0; index--) {
                names.addFirst(targetNames.get(index));
            }
        }
        return allows(Files.readAttributes(current, PosixFileAttributes.class), read);
    }

    // As the kernel does for an account other than root, which can() lets
    // through first: the owner bits apply to the owner alone, then the group
    // bits to any member, then the others bits.
    //
    // 日本語
    // root は先に can() が許可する。それ以外はカーネルと同じく、
    // 所有者なら所有者ビットだけ、該当グループのメンバーならグループビット、
    // それ以外ならその他のビットを適用する。
    private boolean allows(PosixFileAttributes attributes, boolean read) {
        Set<PosixFilePermission> permissions = attributes.permissions();
        if (attributes.owner().getName().equals(name)) {
            return permissions.contains(read ? PosixFilePermission.OWNER_READ : PosixFilePermission.OWNER_EXECUTE);
        }
        if (groups.contains(attributes.group().getName())) {
            return permissions.contains(read ? PosixFilePermission.GROUP_READ : PosixFilePermission.GROUP_EXECUTE);
        }
        return permissions.contains(read ? PosixFilePermission.OTHERS_READ : PosixFilePermission.OTHERS_EXECUTE);
    }
}
