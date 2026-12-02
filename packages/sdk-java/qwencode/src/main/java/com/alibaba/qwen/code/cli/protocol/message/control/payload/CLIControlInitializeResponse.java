package com.alibaba.qwen.code.cli.protocol.message.control.payload;

import com.alibaba.fastjson2.annotation.JSONType;
import com.alibaba.qwen.code.cli.protocol.data.Capabilities;

/**
 * Represents a control initialize response from the CLI.
 *
 *
 * 日本語
 * CLI から届く初期化要求への応答を表す。
 * @author skyfire
 * @version $Id: 0.0.1
 */
@JSONType(typeKey = "subtype", typeName = "initialize")
public class CLIControlInitializeResponse extends ControlResponsePayload {
    public CLIControlInitializeResponse() {
        super();
        this.subtype = "initialize";
    }

    /**
     * The capabilities' information.
     *
     * 日本語
     * 対応機能の情報。
     */
    Capabilities capabilities;

    /**
     * Gets the capabilities information.
     *
     *
     * 日本語
     * 対応機能の情報を取得する。
     * @return The capabilities information
     *
     * 対応機能の情報
     */
    public Capabilities getCapabilities() {
        return capabilities;
    }

    /**
     * Sets the capabilities information.
     *
     *
     * 日本語
     * 対応機能の情報を設定する。
     * @param capabilities The capabilities information
     *
     * 対応機能の情報
     */
    public void setCapabilities(Capabilities capabilities) {
        this.capabilities = capabilities;
    }
}
