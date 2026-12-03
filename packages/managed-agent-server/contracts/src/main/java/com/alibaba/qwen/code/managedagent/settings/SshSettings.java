package com.alibaba.qwen.code.managedagent.settings;

import com.alibaba.qwen.code.runtimebroker.spi.SshRuntimeNode;

import java.util.List;

// 【補足】このファイルの役割: SSH 経由でリモートマシン上に Runtime（qwen プロセス）を起動するための
// 設定値を読み取る「読み取り専用ビュー」のインターフェース。
// - 実装は server モジュールの managedagent/config/SshRuntimeSettings.java（Spring の設定プロパティ）。
// - contracts モジュールにインターフェースだけを置くことで、runtime-ssh モジュール
//   （SshRuntimeProviderFactory など）が Spring 設定クラスに直接依存せずに済む。
// - ManagedAgentSettings.getSsh() から取得される。
public interface SshSettings {
    // 【補足】SSH Runtime 機能全体の有効/無効。false なら SSH ノードは使われない。
    public boolean isEnabled();
    // 【補足】`List<? extends Node>` は Java のワイルドカード型。実装側が Node のサブ型のリストを返せる。
    public List<? extends Node> getNodes();
    // 【補足】ノードを利用できるテナント（tenantId）と操作者（actorId）の組。アクセス許可リストの 1 行。
    public interface Access {
        public String tenantId();
        public String actorId();
    }
    // 【補足】SSH 接続先 1 台分の設定。
    // - sshHost: 接続先ホスト、nodeExecutable/qwenEntry: リモートで起動する node 実行ファイルと qwen のエントリ
    // - stateDirectory: リモート側の状態保存先、allowedRoots: ワークスペースとして許可するディレクトリ
    // - publicationPort: 出力の公開（publication）用ポート、access(): 利用を許可された主体の一覧
    // - admits(): 指定テナント・操作者がこのノードを使えるか判定する
    // - runtimeNode(): runtime-ssh モジュールが使う SPI 形式（SshRuntimeNode）に変換する
    public interface Node {
        public String nodeId();
        public String displayName();
        public String sshHost();
        public String nodeExecutable();
        public String qwenEntry();
        public String stateDirectory();
        public List<String> allowedRoots();
        public int publicationPort();
        public String qwenVersion();
        public List<? extends Access> access();
        public boolean admits(String tenantId, String actorId);
        public SshRuntimeNode runtimeNode();
    }
}
