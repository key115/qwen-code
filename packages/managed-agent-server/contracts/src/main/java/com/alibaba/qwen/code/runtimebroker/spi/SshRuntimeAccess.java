package com.alibaba.qwen.code.runtimebroker.spi;

import com.alibaba.qwen.code.runtimebroker.RuntimeScope;

// 【補足】このファイルの役割: プロバイダーが SSH 関連の共有サービスにアクセスするための入口。
// RuntimeProviderDependencies.ssh() から取得する。connections() は接続群、node(id) は設定済みノード定義、
// runtimeStorage(scope) は Runtime スコープに対応する保存済みリモートディレクトリ情報を返す。
public interface SshRuntimeAccess {
    public SshConnections connections();
    public SshRuntimeNode node(String id);
    public SshRuntimeStorage runtimeStorage(RuntimeScope scope);
}
