package com.alibaba.qwen.code.cli.protocol.message.control.payload;

import com.alibaba.fastjson2.annotation.JSONField;
import com.alibaba.fastjson2.annotation.JSONType;
import com.alibaba.qwen.code.cli.protocol.data.InitializeConfig;

/**
 * Represents a control initialize request to the CLI.
 *
 *
 * 日本語
 * CLI に送る初期化要求を表す。
 * @author skyfire
 * @version $Id: 0.0.1
 */
@JSONType(typeKey = "subtype", typeName = "initialize")
public class CLIControlInitializeRequest extends ControlRequestPayload {
    public CLIControlInitializeRequest() {
        super();
        this.subtype = "initialize";
    }

    /**
     * The initialization configuration.
     *
     * 日本語
     * 初期化時の設定。
     */
    @JSONField(unwrapped = true)
    InitializeConfig initializeConfig = new InitializeConfig();

    /**
     * Gets the initialization configuration.
     *
     *
     * 日本語
     * 初期化時の設定を取得する。
     * @return The initialization configuration
     *
     * 初期化時の設定
     */
    public InitializeConfig getInitializeConfig() {
        return initializeConfig;
    }

    /**
     * Sets the initialization configuration.
     *
     *
     * 日本語
     * 初期化時の設定を設定する。
     * @param initializeConfig The initialization configuration
     *
     * 初期化時の設定
     * @return This instance for method chaining
     *
     * 続けてメソッドを呼び出せるよう、このインスタンスを返す
     */
    public CLIControlInitializeRequest setInitializeConfig(InitializeConfig initializeConfig) {
        this.initializeConfig = initializeConfig;
        return this;
    }
}
