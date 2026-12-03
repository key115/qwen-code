package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;

import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.file.FileAlreadyExistsException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.UUID;

// 【補足】このファイルの役割: 管理対象ストレージのルートディレクトリに置く「マーカーファイル」
// （.qwen-managed-storage.json）の読み書きを担当する。マーカーには登録時のテナント ID・ストレージ ID・
// ホスト ID・デバイス番号・inode・作成時刻などが入っており、WorkspaceStorageGuard が
// 「DB に登録されたストレージと、いまディスク上にあるディレクトリが同一か」を確認するのに使う。
// これがないと、ディレクトリが差し替えられたりマウント先が変わったりしても気付けず、
// 別テナントのデータを誤ってワークスペースにマウントする危険がある。
// 失敗時はすべて WorkspaceExecutionStore.unavailable()（終端エラー）か unavailableTransient()（再試行可）を投げる。
final class WorkspaceStorageMarkers {
    static final String FILE_NAME = ".qwen-managed-storage.json";

    private final ObjectMapper json;

    WorkspaceStorageMarkers(ObjectMapper json) {
        this.json = json;
    }

    // 【補足】マーカーを読む（通常の検証用）。安全のため次を守る:
    //   1. NOFOLLOW_LINKS でシンボリックリンクをたどらない（リンクで別ファイルを読ませる攻撃を防ぐ）
    //   2. 4096 バイトを超えるファイルは拒否する（巨大ファイルによるメモリ消費を防ぐ）
    //   3. 途中で読めなくなったら（read が 0 以下）失敗とする
    // どんな I/O エラーも終端の unavailable() として扱う。
    Marker read(Path root) {
        Path file = root.resolve(FILE_NAME);
        if (!Files.isRegularFile(file, LinkOption.NOFOLLOW_LINKS)) {
            throw WorkspaceExecutionStore.unavailable();
        }
        try (FileChannel channel = FileChannel.open(file, StandardOpenOption.READ,
                LinkOption.NOFOLLOW_LINKS)) {
            if (channel.size() > 4096) {
                throw WorkspaceExecutionStore.unavailable();
            }
            ByteBuffer bytes = ByteBuffer.allocate((int) channel.size());
            while (bytes.hasRemaining()) {
                if (channel.read(bytes) <= 0) {
                    throw WorkspaceExecutionStore.unavailable();
                }
            }
            return json.readValue(bytes.array(), Marker.class);
        } catch (IOException error) {
            throw WorkspaceExecutionStore.unavailable();
        }
    }

    // 【補足】マーカーを原子的に（atomic に）書き出す。手順:
    //   1. ランダムな名前の一時ファイルを CREATE_NEW で作り、内容を書いて force(true) で fsync する
    //   2. Files.createLink でハードリンクを張り、正式な名前で公開する（既存ファイルを上書きしない）
    //   3. 既に正式なファイルがあれば、内容が expected と同じ場合のみ成功扱い（冪等な再登録）
    //   4. ディレクトリ自体も fsync し、リンク作成をクラッシュ後も残るようにする
    //   5. finally で一時ファイルを消し、最後に読み直して expected と一致することを確認する
    // rename ではなくハードリンクを使うのは、別プロセスが同時に書いたマーカーを上書きしないため【推測】。
    void publish(Path root, Marker expected) {
        Path file = root.resolve(FILE_NAME);
        Path temporary = root.resolve(FILE_NAME + "." + UUID.randomUUID() + ".tmp");
        try {
            byte[] bytes = json.writeValueAsBytes(expected);
            try (FileChannel channel = FileChannel.open(temporary, StandardOpenOption.CREATE_NEW,
                    StandardOpenOption.WRITE, LinkOption.NOFOLLOW_LINKS)) {
                ByteBuffer content = ByteBuffer.wrap(bytes);
                while (content.hasRemaining()) {
                    channel.write(content);
                }
                channel.force(true);
            }
            try {
                Files.createLink(file, temporary);
            } catch (FileAlreadyExistsException ignored) {
                if (!expected.equals(read(root))) {
                    throw WorkspaceExecutionStore.unavailable();
                }
            }
            try (FileChannel directory = FileChannel.open(root, StandardOpenOption.READ)) {
                directory.force(true);
            }
        } catch (IOException error) {
            throw WorkspaceExecutionStore.unavailable();
        } finally {
            try {
                Files.deleteIfExists(temporary);
            } catch (IOException ignored) {
                // A leftover temporary file cannot authorize a mount.
                // 残った一時ファイルにはマウントを許可する効力はない。
            }
        }
        if (!expected.equals(read(root))) {
            throw WorkspaceExecutionStore.unavailable();
        }
    }

    // 【補足】read() の状態照会（probe）版。処理は同じだが、例外の分類だけが違う:
    //   - JSON として壊れている（JsonProcessingException）→ 構造的な問題なので終端の unavailable()
    //   - それ以外の I/O エラー → 一時的な障害の可能性があるので再試行可能な unavailableTransient(error)
    // WorkspaceStorageGuard.verifyProbe() から使われる。JsonProcessingException は IOException の
    // サブクラスなので、先に catch しないと下の IOException 側に吸収されてしまう点に注意。
    Marker readProbe(Path root) {
        Path file = root.resolve(FILE_NAME);
        if (!Files.isRegularFile(file, LinkOption.NOFOLLOW_LINKS)) {
            throw WorkspaceExecutionStore.unavailable();
        }
        try (FileChannel channel = FileChannel.open(file,
                StandardOpenOption.READ, LinkOption.NOFOLLOW_LINKS)) {
            if (channel.size() > 4096) {
                throw WorkspaceExecutionStore.unavailable();
            }
            ByteBuffer bytes = ByteBuffer.allocate((int) channel.size());
            while (bytes.hasRemaining()) {
                if (channel.read(bytes) <= 0) {
                    throw WorkspaceExecutionStore.unavailable();
                }
            }
            return json.readValue(bytes.array(), Marker.class);
        } catch (JsonProcessingException error) {
            throw WorkspaceExecutionStore.unavailable();
        } catch (IOException error) {
            throw WorkspaceExecutionStore.unavailableTransient(error);
        }
    }

    // 【補足】record は Java 16 以降の不変データクラス。equals() が全フィールド比較で自動生成されるため、
    // 上の expected.equals(read(root)) で「全項目が一致するか」をそのまま判定できる。
    record Marker(int version, String tenantId, String storageId, String root,
            String hostId, String device, String inode, String birthTime, String registrationId) {
    }
}
