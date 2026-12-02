package com.alibaba.qwen.code.cli.transport;

import java.io.IOException;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeoutException;
import java.util.function.Function;

/**
 * Defines the contract for communication with the Qwen Code CLI.
 *
 *
 * 日本語
 * Qwen Code CLI と通信するための仕様を定める。
 * @author skyfire
 * @version $Id: 0.0.1
 */
public interface Transport {
    /**
     * Gets the transport options used by this transport.
     *
     *
     * 日本語
     * このトランスポートで使用するオプションを取得する。
     * @return The transport options
     *
     * トランスポートのオプション
     */
    TransportOptions getTransportOptions();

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
     * @throws java.io.IOException if starting fails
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
     * @throws java.io.IOException if closing fails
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
     * @throws java.io.IOException if an I/O error occurs
     *
     * 入出力エラーが発生した場合
     * @throws java.util.concurrent.ExecutionException if an execution error occurs
     *
     * 実行中にエラーが発生した場合
     * @throws java.lang.InterruptedException if the operation is interrupted
     *
     * 操作が割り込まれた場合
     * @throws java.util.concurrent.TimeoutException if the operation times out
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
     * @throws java.io.IOException if an I/O error occurs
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
     * @throws java.io.IOException if an I/O error occurs
     *
     * 入出力エラーが発生した場合
     */
    void inputNoWaitResponse(String message) throws IOException;
}
