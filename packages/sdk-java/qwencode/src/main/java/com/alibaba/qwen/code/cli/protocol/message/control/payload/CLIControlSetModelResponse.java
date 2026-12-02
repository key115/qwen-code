package com.alibaba.qwen.code.cli.protocol.message.control.payload;

/**
 * Represents a control response for setting the model in the CLI.
 *
 *
 * 日本語
 * CLI のモデル設定に対する制御応答を表す。
 * @author skyfire
 * @version $Id: 0.0.1
 */
public class CLIControlSetModelResponse {
    /**
     * The subtype of the response ("set_model").
     *
     * 日本語
     * 応答のサブタイプ（"set_model"）。
     */
    String subtype = "set_model";
    /**
     * The model that was set.
     *
     * 日本語
     * 設定されたモデル。
     */
    String model;

    /**
     * Gets the subtype of the response.
     *
     *
     * 日本語
     * 応答のサブタイプを取得する。
     * @return The subtype of the response
     *
     * 応答のサブタイプ
     */
    public String getSubtype() {
        return subtype;
    }

    /**
     * Sets the subtype of the response.
     *
     *
     * 日本語
     * 応答のサブタイプを設定する。
     * @param subtype The subtype of the response
     *
     * 応答のサブタイプ
     */
    public void setSubtype(String subtype) {
        this.subtype = subtype;
    }

    /**
     * Gets the model that was set.
     *
     *
     * 日本語
     * 設定されたモデルを取得する。
     * @return The model that was set
     *
     * 設定されたモデル
     */
    public String getModel() {
        return model;
    }

    /**
     * Sets the model that was set.
     *
     *
     * 日本語
     * 設定されたモデルを設定する。
     * @param model The model that was set
     *
     * 設定されたモデル
     */
    public void setModel(String model) {
        this.model = model;
    }
}
