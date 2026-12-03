package com.alibaba.qwen.code.runtimebroker.spi;

import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;

/** Shared application ports; providers borrow only the dependencies they need. （共有のアプリケーションポート。各プロバイダーは必要な依存だけを借りる。） */
// 【補足】このファイルの役割: プロバイダー（RuntimeProviderFactory.create() に渡される）が使える共有サービスの入れ物。
// 各メソッドは default 実装で「利用不可」の例外を投げ、実際に提供するものだけを server 側で上書きする。
// NONE は何も提供しない空実装（`new X() { }` は Java の匿名クラス）。依存を使わないプロバイダーやテストで使う。
// 必要な依存が無いまま使おうとすると、その場で分かりやすいメッセージで失敗する。
public interface RuntimeProviderDependencies {
    public RuntimeProviderDependencies NONE = new RuntimeProviderDependencies() { };

    public default RuntimeBindingRepository bindings() {
        throw new IllegalStateException("Runtime binding repository is unavailable");
    }

    public default ExternalStorageRegistry externalStorage() {
        throw new IllegalStateException("External Workspace provisioning requires the Managed Session Store database");
    }

    public default SshRuntimeAccess ssh() {
        throw new IllegalStateException("SSH Workspace access is unavailable");
    }
}
