package com.alibaba.qwen.code.runtimebroker.spi;

import com.alibaba.qwen.code.runtimebroker.BrokerValues;

import java.util.List;

/** Trusted server-side SSH configuration; never populated by a Workspace request. （信頼されたサーバー側の SSH ノード設定。Workspace の要求内容から値が入ることは決してない。） */
// 【補足】このファイルの役割: 設定ファイルで定義された 1 台の SSH ノードの情報。
// sshHost は ~/.ssh/config のホスト別名など（任意のコマンド注入を防ぐため文字種を制限）、
// nodeExecutable / qwenEntry はノード上の node 実行ファイルと Qwen Code エントリポイント、
// stateDirectory は状態保存先、allowedRoots は Workspace として使ってよいルートディレクトリの許可リスト、
// publicationPort は出力公開用ポート。パスはすべて制御文字を含まない絶対 POSIX パスでなければならない。
public record SshRuntimeNode(String nodeId, String displayName, String sshHost,
        String nodeExecutable, String qwenEntry, String stateDirectory,
        List<String> allowedRoots, int publicationPort) {
    public SshRuntimeNode {
        BrokerValues.requireId(nodeId, "nodeId");
        BrokerValues.requireId(displayName, "displayName");
        if (sshHost == null || !sshHost.matches("[A-Za-z0-9][A-Za-z0-9._@:-]{0,255}")) {
            throw new IllegalArgumentException("SSH host must be a configured host alias");
        }
        absolute(nodeExecutable);
        absolute(qwenEntry);
        absolute(stateDirectory);
        allowedRoots = List.copyOf(allowedRoots);
        if (allowedRoots.isEmpty() || publicationPort < 1 || publicationPort > 65535) {
            throw new IllegalArgumentException("SSH roots and publication port are required");
        }
        allowedRoots.forEach(SshRuntimeNode::absolute);
    }

    private static void absolute(String path) {
        if (path == null || !path.startsWith("/") || path.codePoints().anyMatch(Character::isISOControl)) {
            throw new IllegalArgumentException("SSH paths must be absolute POSIX paths");
        }
    }
}
