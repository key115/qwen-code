package com.alibaba.qwen.code.cli.protocol.message.control;

import java.util.UUID;

import com.alibaba.fastjson2.annotation.JSONField;
import com.alibaba.fastjson2.annotation.JSONType;
import com.alibaba.qwen.code.cli.protocol.message.MessageBase;
import com.alibaba.qwen.code.cli.protocol.message.control.payload.ControlRequestPayload;

/**
 * Represents a control request to the CLI.
 *
 *
 * 日本語
 * CLI に送る制御要求を表す。
 * @param <R> The type of the request object
 *
 * 要求オブジェクトの型
 * @author skyfire
 * @version $Id: 0.0.1
 */
@JSONType(typeKey = "type", typeName = "control_request")
public class CLIControlRequest<R extends ControlRequestPayload> extends MessageBase {
    /**
     * The ID of the request.
     *
     * 日本語
     * 要求の ID。
     */
    @JSONField(name = "request_id")
    private String requestId = UUID.randomUUID().toString();

    /**
     * The actual request object.
     *
     * 日本語
     * 要求オブジェクトの本体。
     */
    private R request;

    /**
     * Creates a new CLIControlRequest instance and sets the type to "control_request".
     *
     * 日本語
     * CLIControlRequest インスタンスを作成し、メッセージの種類を "control_request" に設定する。
     */
    public CLIControlRequest() {
        super();
        type = "control_request";
    }

    /**
     * Creates a new control request with the specified request object.
     *
     *
     * 日本語
     * 指定の要求オブジェクトから制御要求を作成する。
     * @param request The request object
     *
     * 要求オブジェクト
     * @param <T> The type of the request object
     *
     * 要求オブジェクトの型
     * @return A new control request instance
     *
     * 新しい制御要求のインスタンス
     */
    public static <T extends ControlRequestPayload> CLIControlRequest<T> create(T request) {
        CLIControlRequest<T> controlRequest = new CLIControlRequest<>();
        controlRequest.setRequest(request);
        return controlRequest;
    }

    /**
     * Gets the ID of the request.
     *
     *
     * 日本語
     * 要求の IDを取得する。
     * @return The ID of the request
     *
     * 要求の ID
     */
    public String getRequestId() {
        return requestId;
    }

    /**
     * Sets the ID of the request.
     *
     *
     * 日本語
     * 要求の IDを設定する。
     * @param requestId The ID of the request
     *
     * 要求の ID
     * @return This instance for method chaining
     *
     * 続けてメソッドを呼び出せるよう、このインスタンスを返す
     */
    public CLIControlRequest<R> setRequestId(String requestId) {
        this.requestId = requestId;
        return this;
    }

    /**
     * Gets the actual request object.
     *
     *
     * 日本語
     * 要求オブジェクトの本体を取得する。
     * @return The actual request object
     *
     * 要求オブジェクトの本体
     */
    public R getRequest() {
        return request;
    }

    /**
     * Sets the actual request object.
     *
     *
     * 日本語
     * 要求オブジェクトの本体を設定する。
     * @param request The actual request object
     *
     * 要求オブジェクトの本体
     * @return This instance for method chaining
     *
     * 続けてメソッドを呼び出せるよう、このインスタンスを返す
     */
    public CLIControlRequest<R> setRequest(R request) {
        this.request = request;
        return this;
    }
}
