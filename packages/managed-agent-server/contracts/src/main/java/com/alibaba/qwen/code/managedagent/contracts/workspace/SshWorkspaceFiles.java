package com.alibaba.qwen.code.managedagent.contracts.workspace;

import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.spi.SshRuntimeNode;

import java.util.Map;
// 【補足】このファイルの役割: SSH 接続先（リモートのランタイムノード）にある Workspace のファイル操作の契約。
// 実装は control-plane の SshWorkspaceService で、SSH 越しにリモートの CLI（bootstrap）を呼び出す。
// 利用元は persistence の WorkspaceFileStore（読み取り）と WorkspaceFileUploadStore（アップロード）。
// ローカルの Workspace は LocalWorkspaceFiles が担当する。
public interface SshWorkspaceFiles {
    // 【補足】アップロード先を「凍結」した情報。node は接続先ノード、request はルート・識別情報・marker などを
    // 詰めた要求の雛形、qwenVersion は登録時の CLI バージョン（応答側と一致しなければ拒否する）。
    record FileTarget(SshRuntimeNode node, Map<String, Object> request, String qwenVersion) { }
    // 【補足】バインディングを検証してから、指定したファイルを読み取る（probe 操作）。
    Map<String, Object> files(ContextBinding binding, Map<String, Object> files);
    // 【補足】アップロード先を事前に確定させる。SQL トランザクション内で宛先を決め、
    // 実際の転送（upload）はトランザクションの外で行うために 2 段階に分けている。
    FileTarget freezeFiles(ContextBinding binding);
    // 【補足】freezeFiles() で確定した宛先にファイルを送る。SQL トランザクション中に呼ぶと IllegalStateException。
    Map<String, Object> upload(FileTarget target, Map<String, Object> files);
}
