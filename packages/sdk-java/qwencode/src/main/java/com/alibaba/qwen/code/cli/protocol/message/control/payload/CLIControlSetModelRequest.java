package com.alibaba.qwen.code.cli.protocol.message.control.payload;

import com.alibaba.fastjson2.annotation.JSONType;

/**
 * Represents a control request to set the model in the CLI.
 *
 *
 * 日本語
 * CLI で使用するモデルを設定する制御要求を表す。
 * @author skyfire
 * @version $Id: 0.0.1
 */
@JSONType(typeKey = "subtype", typeName = "set_model")
public class CLIControlSetModelRequest extends ControlRequestPayload {
    public CLIControlSetModelRequest() {
        super();
        this.subtype = "set_model";
    }

    /**
     * The model to set.
     *
     * 日本語
     * 設定するモデル。
     */
    String model;

    /**
     * Gets the model to set.
     *
     *
     * 日本語
     * 設定するモデルを取得する。
     * @return The model to set
     *
     * 設定するモデル
     */
    public String getModel() {
        return model;
    }

    /**
     * Sets the model to set.
     *
     *
     * 日本語
     * 設定するモデルを設定する。
     * @param model The model to set
     *
     * 設定するモデル
     */
    public void setModel(String model) {
        this.model = model;
    }
}
