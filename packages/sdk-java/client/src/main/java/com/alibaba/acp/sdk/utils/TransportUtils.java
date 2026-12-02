package com.alibaba.acp.sdk.utils;

import java.io.IOException;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeoutException;

import com.alibaba.acp.sdk.protocol.jsonrpc.Message;
import com.alibaba.acp.sdk.transport.Transport;
import com.alibaba.fastjson2.JSON;

/**
 * Transport Utilities Class
 *
 * Provides common utility methods related to the transport layer, such as sending messages and waiting for single-line responses.
 *
 *
 * 日本語
 * トランスポートのユーティリティ。
 *
 * メッセージの送信や 1 行の応答の待ち受けなど、通信処理を補助するメソッドを提供する。
 * @author SkyFire
 * @version 0.0.1
 */
public class TransportUtils {
    /**
     * Sends a message and waits for a single-line response through the transport layer
     *
     * Sends the message to the transport layer, waits and receives a single-line response, then parses it into an object of the specified type.
     *
     *
     * 日本語
     * トランスポートを介してメッセージを送信し、1 行の応答を待つ。
     *
     * メッセージを送り、受け取った 1 行の応答を指定の型のオブジェクトに変換する。
     * @param transport Transport instance for sending and receiving messages
     *
     * メッセージの送受信に使うトランスポート
     * @param message Message object to send
     *
     * 送信するメッセージオブジェクト
     * @param responseClass Target type for the response message
     *
     * 応答メッセージの変換先の型
     * @param <C> Type of the response object
     *
     * 応答オブジェクトの型
     * @return Parsed response object
     *
     * 解析した応答オブジェクト
     * @throws IOException Thrown when IO operations fail
     *
     * 入出力操作に失敗した場合
     * @throws ExecutionException Thrown when an error occurs during execution
     *
     * 実行中にエラーが発生した場合
     * @throws InterruptedException Thrown when the operation is interrupted
     *
     * 操作が割り込まれた場合
     * @throws TimeoutException Thrown when the operation times out
     *
     * 操作がタイムアウトした場合
     */
    public static <C> C inputWaitForOneLine(Transport transport, Message message, Class<C> responseClass) throws IOException, ExecutionException, InterruptedException, TimeoutException {
        return JSON.parseObject(transport.inputWaitForOneLine(message.toString()), responseClass);
    }
}
