package com.alibaba.qwen.code.runtimebroker.http;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URI;

// 【補足】このファイルの役割: Runtime Broker の HTTP プロトコル処理（RuntimeBrokerHttpProtocol）が
// 扱う「1 回の HTTP リクエスト/レスポンスのやり取り」を抽象化したインターフェース。
// メソッド名は JDK 組み込み HTTP サーバーの com.sun.net.httpserver.HttpExchange に似せてあり、
// プロトコル処理を Servlet API に直接依存させない。
// 実装は RuntimeBrokerHttpController の内部クラス ServletExchange（Servlet の非同期処理で実装）。
// 典型的な使い方: getRequestBody で読み → setResponseHeader → sendResponseHeaders(ステータス, 長さ)
// → getResponseBody に書き込み → close でやり取りを完了させる。
// 修飾子なし（package-private）なので、同じ http パッケージの中だけで使う。
interface BrokerHttpExchange {
    URI getRequestURI();

    String getRequestMethod();

    String getRequestHeader(String name);

    void setResponseHeader(String name, String value);

    InputStream getRequestBody() throws IOException;

    OutputStream getResponseBody() throws IOException;

    void sendResponseHeaders(int status, long contentLength) throws IOException;

    void close();
}
