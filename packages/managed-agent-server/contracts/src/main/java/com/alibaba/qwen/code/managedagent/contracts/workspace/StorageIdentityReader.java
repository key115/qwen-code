package com.alibaba.qwen.code.managedagent.contracts.workspace;

import java.io.IOException;
import java.nio.file.Path;
// 【補足】このファイルの役割: Workspace のストレージルートが「登録時と同じ実体か」を判定するための
// 識別情報（Identity）を読み取る契約。同じパスでも削除・再作成や別ディスクのマウントで inode や作成時刻が
// 変わるため、これを比較してすり替えを検出する。
// 実装は adapters の NativeStorageIdentityReader（Linux / macOS のファイル属性から読む）。
// persistence の WorkspaceStorageGuard / WorkspaceCreationRoots / JdbcSshWorkspaceStore などが使う。
public interface StorageIdentityReader {
    // 【補足】root: 正規化済みのルートパス、hostId: マシン ID のハッシュ（同一ホスト判定用）、
    // device / inode: デバイス番号と inode 番号、birthTime: ディレクトリの作成時刻。
    record Identity(String root, String hostId, String device, String inode, String birthTime) { }
    // 【補足】現行形式の識別情報を読む。
    Identity read(Path root) throws IOException;

    // 【補足】旧形式の識別情報を読む（macOS で再起動により変わりうるデバイス番号を使っていた頃の形式）。
    // 既定実装は read() と同じ。Java 8 以降のインターフェースは default メソッドで実装を持てる。
    default Identity readLegacy(Path root) throws IOException {
        return read(root);
    }
}
