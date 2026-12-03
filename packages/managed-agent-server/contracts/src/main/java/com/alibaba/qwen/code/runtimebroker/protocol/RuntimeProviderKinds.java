package com.alibaba.qwen.code.runtimebroker.protocol;

// 【補足】このファイルの役割: Runtime（エージェントを実際に動かす実行環境）をどう用意するかを表す
// プロビジョナー種別（provisioner kind）の文字列定数。設定ファイルや DB に保存される値と一致する。
// - local-process: 管理サーバーと同じホストでローカルプロセスとして起動
// - ssh-process: SSH 接続先のノードでプロセスとして起動（spi/SshRuntime* 参照）
// - external-scratch / external-workspace: 外部の HTTP プロバイダーに Runtime を用意させる（ExternalRuntimeKinds 参照）
// Java の定数クラスとして private コンストラクタでインスタンス化を禁止している。
public final class RuntimeProviderKinds {
    public static final String LOCAL_PROCESS = "local-process";
    public static final String SSH_PROCESS = "ssh-process";
    public static final String EXTERNAL_SCRATCH = "external-scratch";
    public static final String EXTERNAL_WORKSPACE = "external-workspace";
    private RuntimeProviderKinds() { }
}
