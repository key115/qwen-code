package com.alibaba.qwen.code.managedagent.contracts.extensions;

import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Path;
import java.util.concurrent.atomic.AtomicBoolean;

// 【補足】このファイルの役割: 拡張機能パッケージのアーカイブを「ハッシュ検証付きで」保存・取り出す
// 上位のインターフェース（下位の生の保存先は ExtensionArchiveStorage）。
// 実装: adapters/.../extensions/ManagedExtensionArchiveStore。
// 利用元: control-plane/.../extensions/ManagedExtensionPackageService。
// - put(): アーカイブを検証して保存し、バイト数を返す
// - verify(): 保存済みアーカイブを検証済みの一時ファイル（Archive）として取り出す
public interface ExtensionArchives {
    public boolean configured();
    public long put(String tenant, String workspace, String digest, InputStream archive) throws IOException;
    public Archive verify(String tenant, String workspace, String digest, long expectedLength) throws IOException;

    // 【補足】検証済みアーカイブの一時ファイルへの「貸し出し（lease）」を表す。path() で読み、
    // 使い終わったら close() する（try-with-resources 推奨）。close() で release が 1 回だけ実行され、
    // 一時ファイルの削除と同時展開数の枠の返却が行われる。AtomicBoolean.compareAndSet で
    // 複数回・複数スレッドから close() されても release が二重実行されないようにしている。
    final class Archive implements AutoCloseable {
        private final Path path;
        private final Runnable release;
        private final AtomicBoolean closed = new AtomicBoolean();
        public Archive(Path path, Runnable release) {
            this.path = path;
            this.release = release;
        }
        public Path path() { return path; }
        @Override public void close() {
            if (closed.compareAndSet(false, true)) {
                release.run();
            }
        }
    }
}
