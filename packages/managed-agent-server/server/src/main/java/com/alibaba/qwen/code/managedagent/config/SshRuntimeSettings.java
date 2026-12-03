package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.settings.SshSettings;
import com.alibaba.qwen.code.runtimebroker.spi.SshRuntimeNode;
import lombok.Getter;
import lombok.Setter;

import java.util.List;

// 【補足】このファイルの役割: SSH で接続するリモートマシン（ノード）上でエージェントを実行する
// 機能の設定値を保持するクラス。設定ファイル（qwen.managed-agent.runtime-broker.ssh.* 等）から
// Spring がバインドする。@Getter / @Setter は Lombok がアクセサを自動生成する注釈。
// - enabled: SSH ランタイム機能の有効/無効
// - nodes: 利用可能なノードの一覧。各ノードに実行ファイルの場所・許可するルートディレクトリ・
//   利用を許すテナント/ユーザー（access）などを持つ。
@Getter
@Setter
public class SshRuntimeSettings implements SshSettings {
    private boolean enabled;
    private List<Node> nodes = List.of();

    // 【補足】Lombok の setter を上書きし、外部から渡されたリストを不変コピーにして保持する
    // （呼び出し元が後でリストを書き換えても設定が変わらないように）。
    public void setNodes(List<Node> nodes) {
        this.nodes = List.copyOf(nodes);
    }

    public record Access(String tenantId, String actorId)
            implements SshSettings.Access {}

    public record Node(
            String nodeId,
            String displayName,
            String sshHost,
            String nodeExecutable,
            String qwenEntry,
            String stateDirectory,
            List<String> allowedRoots,
            int publicationPort,
            String qwenVersion,
            List<Access> access)
            implements SshSettings.Node {
        // 【補足】record のコンパクトコンストラクタ（引数リストを書かない形）。フィールド代入の前に
        // 値を正規化・検証できる。ここでは null のリストを空リストに置き換え、qwenVersion の固定
        // （バージョン指定）を必須にし、さらに SshRuntimeNode を試しに生成して残りの項目を
        // 検証させている（生成結果は捨てる。不正なら例外で設定読み込みが失敗する）。
        public Node {
            allowedRoots = allowedRoots == null ? List.of() : List.copyOf(allowedRoots);
            access = access == null ? List.of() : List.copyOf(access);
            if (qwenVersion == null || qwenVersion.isBlank()) {
                throw new IllegalArgumentException("SSH node requires a pinned qwenVersion");
            }
            new SshRuntimeNode(nodeId, displayName, sshHost, nodeExecutable,
                    qwenEntry, stateDirectory, allowedRoots, publicationPort);
        }

        // 【補足】指定のテナント・ユーザーがこのノードを使えるか。record の equals は全フィールド比較なので、
        // access に (tenantId, actorId) の完全一致があるときだけ true。
        public boolean admits(String tenantId, String actorId) {
            return access.contains(new Access(tenantId, actorId));
        }

        public SshRuntimeNode runtimeNode() {
            return new SshRuntimeNode(nodeId, displayName, sshHost, nodeExecutable,
                    qwenEntry, stateDirectory, allowedRoots, publicationPort);
        }
    }
}
