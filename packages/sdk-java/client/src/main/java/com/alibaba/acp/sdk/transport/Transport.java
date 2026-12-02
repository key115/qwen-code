package com.alibaba.acp.sdk.transport;

import java.io.IOException;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeoutException;
import java.util.function.Function;

/**
 * ACP (Agent Client Protocol) Transport Interface
 *
 * Defines the transport layer contract for communication with AI agents, including message sending, receiving, and connection management functions.
 * Classes implementing this interface should provide a reliable message transmission mechanism.
 *
 *
 * 日本語
 * ACP（Agent Client Protocol）の通信インターフェース。
 *
 * メッセージの送受信や接続管理など、AI エージェントと通信するためのトランスポートの仕様を定める。
 * このインターフェースを実装するクラスは、メッセージを確実に送受信できるようにする。
 * @author SkyFire
 * @version 0.0.1
 */
public interface Transport {
    /**
     * Checks if the transport is currently reading.
     *
     *
     * 日本語
     * トランスポートが現在読み取り中か確認する。
     * @return true if reading, false otherwise
     *
     * 読み取り中なら true、それ以外は false
     */
    boolean isReading();

    /**
     * Starts the transport.
     *
     *
     * 日本語
     * トランスポートを起動する。
     * @throws IOException if starting fails
     *
     * 起動に失敗した場合
     */
    void start() throws IOException;

    /**
     * Closes the transport and releases resources.
     *
     *
     * 日本語
     * トランスポートを閉じ、リソースを解放する。
     * @throws IOException if closing fails
     *
     * 終了処理に失敗した場合
     */
    void close() throws IOException;

    /**
     * Checks if the transport is available for communication.
     *
     *
     * 日本語
     * トランスポートを通信に使用できるか調べる。
     * @return true if available, false otherwise
     *
     * 通信可能なら true、それ以外は false
     */
    boolean isAvailable();

    /**
     * Sends a message and waits for a single-line response.
     *
     *
     * 日本語
     * メッセージを送信し、1 行の応答を待つ。
     * @param message The message to send
     *
     * 送信するメッセージ
     * @return The response message
     *
     * 応答メッセージ
     * @throws IOException if an I/O error occurs
     *
     * 入出力エラーが発生した場合
     * @throws ExecutionException if an execution error occurs
     *
     * 実行中にエラーが発生した場合
     * @throws InterruptedException if the operation is interrupted
     *
     * 操作が割り込まれた場合
     * @throws TimeoutException if the operation times out
     *
     * 操作がタイムアウトした場合
     */
    String inputWaitForOneLine(String message) throws IOException, ExecutionException, InterruptedException, TimeoutException;

    /**
     * Sends a message and waits for a multi-line response.
     *
     *
     * 日本語
     * メッセージを送信し、複数行の応答を待つ。
     * @param message The message to send
     *
     * 送信するメッセージ
     * @param callBackFunction A function to process each line of the response
     *
     * 応答を 1 行ずつ処理する関数
     * @throws IOException if an I/O error occurs
     *
     * 入出力エラーが発生した場合
     */
    void inputWaitForMultiLine(String message, Function<String, Boolean> callBackFunction) throws IOException;

    /**
     * Sends a message without waiting for a response.
     *
     *
     * 日本語
     * メッセージを送信し、応答を待たずに戻る。
     * @param message The message to send
     *
     * 送信するメッセージ
     * @throws IOException if an I/O error occurs
     *
     * 入出力エラーが発生した場合
     */
    void inputNoWaitResponse(String message) throws IOException;
}
