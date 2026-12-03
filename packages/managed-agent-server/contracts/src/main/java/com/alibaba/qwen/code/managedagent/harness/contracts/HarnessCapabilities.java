package com.alibaba.qwen.code.managedagent.harness.contracts;

import java.util.List;

// 【補足】このファイルの役割: Hosted Harness が GET capabilities で返す「自分が何に対応しているか」の情報。
// - adapters の HarnessNegotiation.capabilities() が SDK の値から詰め替えて生成する。
// - server の ManagedAgentPreflight（起動時チェック）や HarnessPoolConnector が、
//   プロトコルのバージョン互換・ケイパビリティのダイジェスト一致・ブート ID を確認するのに使う。
// 主なフィールド:
// - currentProtocolVersion / supportedProtocolVersions: Harness が話せるプロトコルの版
// - bootId: Harness プロセスの起動ごとに変わる ID（再起動の検出に使う。HarnessGenerationFailure 参照）
// - instanceId: Harness インスタンスの識別子
// - capabilityDigest: 機能セットのハッシュ。Java 側の期待値と違えば HarnessCapabilityFailure になる
// - lifecycleProtocolVersion / lifecycleV2Profiles: ワークスペースのライフサイクル操作のプロトコル版と対応プロファイル
// - titleProtocolVersion: セッションタイトル生成のプロトコル版
// - features: 任意機能のフラグ一覧
// 【補足】Java の record は不変のデータクラス（コンストラクタ・アクセサ・equals/hashCode を自動生成）。
// 自動生成アクセサは currentProtocolVersion() という名前なので、JavaBeans 形式の getXxx() を別途定義している。
public record HarnessCapabilities(int currentProtocolVersion, List<Integer> supportedProtocolVersions, String bootId, String instanceId, String capabilityDigest, int lifecycleProtocolVersion, List<String> features, int titleProtocolVersion, List<String> lifecycleV2Profiles) {
    public int getCurrentProtocolVersion() { return currentProtocolVersion; }
    public List<Integer> getSupportedProtocolVersions() { return supportedProtocolVersions; }
    public String getBootId() { return bootId; }
    public String getInstanceId() { return instanceId; }
    public String getCapabilityDigest() { return capabilityDigest; }
    public int getLifecycleProtocolVersion() { return lifecycleProtocolVersion; }
    public List<String> getFeatures() { return features; }
    public int getTitleProtocolVersion() { return titleProtocolVersion; }
    public List<String> getLifecycleV2Profiles() { return lifecycleV2Profiles; }
}
