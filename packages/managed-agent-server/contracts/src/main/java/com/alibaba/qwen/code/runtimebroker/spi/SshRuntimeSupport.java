package com.alibaba.qwen.code.runtimebroker.spi;

import java.net.URI;

// 【補足】このファイルの役割: SshConnections を生成するファクトリ。publicationEndpoint は
// SSH ノードから出力を公開する際の管理サーバー側の宛先 URI。実装は runtime-ssh モジュール側【推測】。
public interface SshRuntimeSupport {
    public SshConnections createConnections(URI publicationEndpoint);
}
