package com.alibaba.qwen.code.managedagent.harness;

import java.net.URI;
import java.util.List;

// 【補足】このファイルの役割: Harness（エージェントを実際に実行する Qwen Code デーモン）の
// プールを構成するインスタンス一覧を取得する「発見（discovery）」の抽象。
// 現状の実装は server/.../config/HarnessConfiguration にある静的設定（static）のラムダだけで、
// 設定ファイルに列挙した 1〜256 個のインスタンスを返す。
// 利用元: HarnessPoolConnector.refresh()。定期的に snapshot() を呼んで受け付け可能なメンバーを更新する。
public interface HarnessDiscovery extends AutoCloseable {
    Snapshot snapshot();

    // 【補足】既定では解放するリソースがないので何もしない（動的発見の実装ではここで接続を閉じる想定）。
    @Override
    default void close() {
    }

    // 【補足】Harness インスタンス 1 つ。accepting=false なら新しいセッションの割り当て対象から外す（退避中）。
    record Endpoint(String instanceId, URI baseUri, boolean accepting) {
    }

    // 【補足】ある時点のインスタンス一覧。current=false（情報が古い・取得失敗）なら、
    // HarnessPoolConnector はどのインスタンスにも新規割り当てをしない。
    // コンパクトコンストラクタで List.copyOf により不変リストにして、外部からの変更を防ぐ。
    record Snapshot(List<Endpoint> endpoints, boolean current) {
        public Snapshot {
            endpoints = List.copyOf(endpoints);
        }
    }
}
