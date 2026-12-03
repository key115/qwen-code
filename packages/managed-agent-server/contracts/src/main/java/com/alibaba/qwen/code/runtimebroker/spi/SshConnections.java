package com.alibaba.qwen.code.runtimebroker.spi;

import com.alibaba.qwen.code.runtimebroker.RuntimeLease;

import java.net.URI;
import java.util.Map;

// 【補足】このファイルの役割: ssh-process プロビジョナーが使う、SSH ノードへの接続群を管理するインターフェース。
// 実装は runtime-ssh モジュール側（SshRuntimeSupport.createConnections() で生成）。
// - bootstrap / upload: ノード上で Worker を起動するための準備やファイル転送を行い、結果を Map で返す。
// - register / registerDirect: リース（Runtime の利用権）と接続を対応付ける。forget で対応付けを解除する。
// - resolveEndpoint: リースに対応する Worker へ到達するための URI（SSH トンネル経由等）を返す。
// - publicationEndpoint: ノードから管理サーバーへ出力を公開（publication）する際の宛先。
// AutoCloseable なので try-with-resources で使え、close() で全接続を閉じる（close は例外を投げないよう上書き）。
public interface SshConnections extends AutoCloseable {
    public Map<String, Object> bootstrap(SshRuntimeNode node, Map<String, Object> fields);

    public Map<String, Object> upload(SshRuntimeNode node, Map<String, Object> fields);

    public void register(RuntimeLease lease, SshRuntimeNode node);

    public void registerDirect(RuntimeLease lease);

    public URI resolveEndpoint(RuntimeLease lease);

    public URI publicationEndpoint(SshRuntimeNode node);

    public void forget(RuntimeLease lease);

    @Override
    public void close();
}
