package com.alibaba.qwen.code.managedagent.adapters.extensions;

import com.alibaba.qwen.code.managedagent.contracts.extensions.ExtensionArchiveStorage;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import org.apache.commons.codec.digest.DigestUtils;
import org.apache.commons.lang3.StringUtils;

import java.io.IOException;
import java.io.InputStream;
import java.nio.channels.FileChannel;
import java.nio.file.FileAlreadyExistsException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.nio.file.attribute.PosixFilePermissions;

// 【補足】このファイルの役割: 拡張機能（extension）パッケージのアーカイブ（.tar.gz）を
// ローカルのディレクトリに保存・読み出しする ExtensionArchiveStorage の既定実装。
// 保存場所は <artifactDirectory>/<テナントとワークスペースから作ったキー>/<SHA-256>.tar.gz。
// 内容のハッシュ（digest）をファイル名にする「内容アドレス方式」なので、同じ内容は 1 回だけ保存される。
// 生成元: server/.../config/ExtensionArchiveStorageAutoConfiguration（他の実装 Bean がなければこれを使う）。
// 利用元: ManagedExtensionArchiveStore（ハッシュ検証・一時ファイル化を担当する上位層）。
public final class DirectoryExtensionArchiveStorage implements ExtensionArchiveStorage {
    private final ManagedAgentSettings properties;

    public DirectoryExtensionArchiveStorage(ManagedAgentSettings properties) { this.properties = properties; }
    public boolean configured() { return !StringUtils.isBlank(properties.getExtensions().getArtifactDirectory()); }
    public void validateConfiguration() {
        if (!configured()) {
            throw new IllegalStateException("Extension archive directory is required");
        }
    }

    // 【補足】まだ存在しなければ保存する。クラッシュしても壊れたファイルを残さないための手順:
    //   1. 保存先ディレクトリを作成し、シンボリックリンクなら拒否（別の場所への書き込み誘導を防ぐ）。
    //      POSIX ファイルシステムなら権限を所有者のみ（rwx------）にする
    //   2. 同じディレクトリに一時ファイル（.extension-*.part）を作って内容を書き込み、force(true) で
    //      ディスクへ確実に書き出す（fsync）
    //   3. Files.createLink() でハードリンクを作って正式名で公開する。既に存在すれば失敗するので、
    //      「無ければ作る」をアトミックに実現できる（rename と違い既存ファイルを上書きしない）
    //   4. 既に存在した場合は、サイズとハッシュが一致するか確認する（不一致なら 503）
    //   5. 親ディレクトリも fsync してリンクの作成を永続化し、最後に一時ファイルを削除する
    public void putIfAbsent(Key key, long byteLength, InputStream content) throws IOException {
        Path target = path(key);
        Files.createDirectories(target.getParent());
        if (Files.isSymbolicLink(target.getParent())) {
            throw unavailable();
        }
        if (Files.getFileStore(target.getParent()).supportsFileAttributeView("posix")) {
            Files.setPosixFilePermissions(target.getParent(), PosixFilePermissions.fromString("rwx------"));
        }
        Path temporary = Files.createTempFile(target.getParent(), ".extension-", ".part");
        try {
            try (var output = Files.newOutputStream(temporary)) {
                content.transferTo(output);
            }
            try (FileChannel file = FileChannel.open(temporary, StandardOpenOption.WRITE)) {
                file.force(true);
            }
            try {
                Files.createLink(target, temporary);
            } catch (FileAlreadyExistsException existing) {
                try (InputStream input = open(key)) {
                    if (Files.size(target) != byteLength || !key.digest().equals(DigestUtils.sha256Hex(input))) {
                        throw unavailable();
                    }
                }
            }
            try (FileChannel parent = FileChannel.open(target.getParent(), StandardOpenOption.READ)) {
                parent.force(true);
            }
        } finally {
            Files.deleteIfExists(temporary);
        }
    }

    // 【補足】保存済みアーカイブを読み出す。シンボリックリンクはたどらず（NOFOLLOW_LINKS）、
    // 通常ファイルでなければ 503 にする。
    public InputStream open(Key key) throws IOException {
        Path target = path(key);
        if (!Files.isRegularFile(target, LinkOption.NOFOLLOW_LINKS)) {
            throw unavailable();
        }
        return Files.newInputStream(target, LinkOption.NOFOLLOW_LINKS);
    }

    // 【補足】キーから保存先パスを計算する。digest は小文字 16 進 64 桁（SHA-256）であることを検証し、
    // テナント・ワークスペース ID はハッシュ化したキー（ManagedSchemaKeys.key）にしてディレクトリ名に使う
    // （ID をそのままパスに使うと "../" などでディレクトリ外に出られるため）。
    private Path path(Key key) {
        validateConfiguration();
        if (key.digest() == null || !key.digest().matches("[a-f0-9]{64}")) {
            throw new IllegalArgumentException("Invalid archive digest");
        }
        Path root = Path.of(properties.getExtensions().getArtifactDirectory()).toAbsolutePath().normalize();
        Path scope = root.resolve(ManagedSchemaKeys.key(key.tenantId(), key.workspaceId()));
        if (Files.isSymbolicLink(root) || Files.isSymbolicLink(scope)) {
            throw unavailable();
        }
        return scope.resolve(key.digest() + ".tar.gz");
    }

    private static ManagedAgentException unavailable() {
        return new ManagedAgentException(503, "extension_package_unavailable", "The saved extension archive is unavailable.");
    }
}
