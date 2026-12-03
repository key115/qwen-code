package com.alibaba.qwen.code.managedagent.adapters.extensions;

import com.alibaba.qwen.code.managedagent.contracts.extensions.ExtensionArchiveStorage;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ExtensionArchives;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import org.apache.commons.codec.binary.Hex;
import org.apache.commons.codec.digest.DigestUtils;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Component;

import java.io.IOException;
import java.io.InputStream;
import java.io.UncheckedIOException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.time.Instant;
import java.util.concurrent.Semaphore;

// 【補足】このファイルの役割: 拡張機能パッケージのアーカイブを、ハッシュ検証付きで保存・取り出しする
// ExtensionArchives 実装（Spring の @Component として自動登録される）。
// 実際の保存先は ExtensionArchiveStorage（既定はディレクトリ実装 DirectoryExtensionArchiveStorage）に委譲する。
// 呼び出し元: control-plane/.../extensions/ManagedExtensionPackageService（put() で保存、verify() で取り出し）。
// どちらも一度ローカルの一時ファイルへ書き出し（stage）、サイズ上限（100MiB）・期限（120 秒）・
// SHA-256 の一致を確認してから使う。検証済みの一時ファイルは Archive として呼び出し元に貸し出され、
// close() で削除される。
@Component
public class ManagedExtensionArchiveStore implements ExtensionArchives {
    private final ExtensionArchiveStorage storage;
    // 【補足】同時に一時ファイルへ展開（staging）できる数を 4 件に制限するセマフォ。
    // 100MiB 級のアーカイブを無制限に並行して書き出してディスクや I/O を使い切らないため。
    // 空きがなければ待たずに 503（extension_staging_busy）を返す。
    private final Semaphore staging = new Semaphore(4);

    @Autowired
    public ManagedExtensionArchiveStore(ExtensionArchiveStorage storage) {
        this.storage = storage;
        if (configured()) {
            storage.validateConfiguration();
        }
    }

    public ManagedExtensionArchiveStore(ManagedAgentSettings properties) {
        this(new DirectoryExtensionArchiveStorage(properties));
    }

    // 【補足】保存先が使える状態か。ディレクトリ実装の場合だけディレクトリ設定の有無で判断し、
    // それ以外の実装（OSS 等の差し替え Bean）は常に設定済みとみなす。
    // `instanceof ... directory` は Java 16 以降のパターンマッチング（キャストと変数宣言を同時に行う）。
    public boolean configured() {
        return !(storage instanceof DirectoryExtensionArchiveStorage directory) || directory.configured();
    }

    // 【補足】アーカイブを保存し、そのバイト数を返す。まず一時ファイルに展開して digest と一致するか確かめ、
    // 一致したものだけを保存先へ渡す。保存先への書き込みで I/O エラーが起きた場合は、
    // 書き込めたか分からないので「結果不明（write outcome is unknown）」として 503 にする。
    public long put(String tenant, String workspace, String digest, InputStream source) throws IOException {
        requireConfigured(digest);
        try (Archive staged = stage(source, digest, -1)) {
            long length = Files.size(staged.path());
            try (InputStream input = Files.newInputStream(staged.path(), LinkOption.NOFOLLOW_LINKS)) {
                storage.putIfAbsent(new ExtensionArchiveStorage.Key(tenant, workspace, digest), length, input);
            }
            return length;
        } catch (IOException error) {
            throw new ManagedAgentException(503, "extension_package_unavailable", "The extension archive write outcome is unknown.", error);
        }
    }

    // 【補足】保存済みアーカイブを読み出して一時ファイルに展開し、記録上の長さ・digest と一致するか検証して返す。
    // 保存後の改ざんや破損を、ランタイムへ渡す前に検出するため。呼び出し元は使い終わったら close() する。
    public Archive verify(String tenant, String workspace, String digest, long length) throws IOException {
        requireConfigured(digest);
        if (length < 1 || length > ManagedExtensionPackages.MAX_ARCHIVE_BYTES) {
            throw unavailable();
        }
        Archive staged = null;
        try (InputStream input = storage.open(new ExtensionArchiveStorage.Key(tenant, workspace, digest))) {
            staged = stage(input, digest, length);
        } catch (IOException | RuntimeException error) {
            if (staged != null) {
                staged.close();
            }
            if (error instanceof IOException) {
                throw new ManagedAgentException(503, "extension_package_unavailable", "The saved extension archive cannot be read.", error);
            }
            throw error;
        }
        return staged;
    }

    // 【補足】入力を一時ファイルへコピーしながら SHA-256 を計算する。手順:
    //   1. セマフォを取得（取れなければ 503）
    //   2. 64KiB ずつ読み、割り込み・期限超過（120 秒）・100MiB 超過を毎回チェック
    //   3. 空・長さ不一致・digest 不一致なら失敗。expectedLength >= 0（verify から＝保存済みデータの読み出し）
    //      なら保存データの破損として 503、put からならクライアントの送信内容の誤りとして 400
    //   4. 成功したら Archive を返す。セマフォの解放と一時ファイル削除は Archive.close() に任せる
    //      （retained=true）。失敗時は finally でその場で削除・解放する
    private Archive stage(InputStream input, String digest, long expectedLength) throws IOException {
        if (!staging.tryAcquire()) {
            throw new ManagedAgentException(503, "extension_staging_busy", "Extension archive staging is busy.");
        }
        Path temporary = null;
        boolean retained = false;
        try {
            temporary = Files.createTempFile("managed-extension-", ".archive");
            long length = 0;
            var hash = DigestUtils.getSha256Digest();
            Instant deadline = Instant.now().plusSeconds(120);
            try (var output = Files.newOutputStream(temporary)) {
                byte[] buffer = new byte[64 * 1024];
                int count;
                while ((count = input.read(buffer)) != -1) {
                    if (Thread.currentThread().isInterrupted() || Instant.now().isAfter(deadline)) {
                        throw new IOException("Extension archive staging deadline exceeded");
                    }
                    length += count;
                    if (length > ManagedExtensionPackages.MAX_ARCHIVE_BYTES) {
                        throw new ManagedAgentException(413, "extension_package_too_large", "Extension archive exceeds 100 MiB.");
                    }
                    hash.update(buffer, 0, count);
                    output.write(buffer, 0, count);
                }
            }
            if (length == 0 || expectedLength >= 0 && length != expectedLength
                    || !digest.equals(Hex.encodeHexString(hash.digest()))) {
                if (expectedLength >= 0) {
                    throw unavailable();
                }
                throw new ManagedAgentException(400, "extension_package_digest_mismatch", "Extension archive digest does not match its contents.");
            }
            Path leased = temporary;
            Archive result = new Archive(leased, () -> {
                try {
                    Files.deleteIfExists(leased);
                } catch (IOException error) {
                    throw new UncheckedIOException(error);
                } finally {
                    staging.release();
                }
            });
            retained = true;
            return result;
        } finally {
            if (!retained) {
                try {
                    if (temporary != null) {
                        Files.deleteIfExists(temporary);
                    }
                } finally {
                    staging.release();
                }
            }
        }
    }

    private void requireConfigured(String digest) {
        if (!configured()) {
            throw unavailable();
        }
        if (digest == null || !digest.matches("[a-f0-9]{64}")) {
            throw new ManagedAgentException(400, "invalid_request", "Invalid extension digest.");
        }
    }

    private static ManagedAgentException unavailable() {
        return new ManagedAgentException(503, "extension_package_unavailable", "The saved extension archive is unavailable.");
    }
}
