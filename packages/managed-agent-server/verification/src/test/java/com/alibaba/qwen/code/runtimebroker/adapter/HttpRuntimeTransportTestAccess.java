package com.alibaba.qwen.code.runtimebroker.adapter;

import java.net.http.HttpClient;
import java.time.Duration;

// 【補足】このファイルの役割: HttpRuntimeTransport のコンストラクタ（パッケージプライベート）を、
// 別モジュールのテストから呼べるようにする橋渡しクラス。同じパッケージ名に置くことで Java の
// パッケージ可視性を利用している。テストでは任意の HttpClient（スタブ等）とタイムアウトを注入して使う。
public final class HttpRuntimeTransportTestAccess {
    private HttpRuntimeTransportTestAccess() {
    }

    public static HttpRuntimeTransport create(HttpClient client, Duration timeout) {
        return new HttpRuntimeTransport(client, timeout);
    }
}
