package com.alibaba.qwen.code.cli.protocol.data.behavior;

import com.alibaba.fastjson2.annotation.JSONType;

/**
 * Represents a deny behavior that rejects an operation.
 *
 *
 * 日本語
 * 操作を拒否する判断を表す。
 * @author skyfire
 * @version $Id: 0.0.1
 */
@JSONType(typeKey = "operation", typeName = "deny")
public class Deny extends Behavior {
    /**
     * Creates a new Deny instance and sets the behavior to deny.
     *
     * 日本語
     * Deny インスタンスを作成し、判断を deny に設定する。
     */
    public Deny() {
        super();
        this.behavior = Operation.deny;
    }

    /**
     * The message explaining why the operation was denied.
     *
     * 日本語
     * 操作を拒否した理由を示すメッセージ。
     */
    String message;

    /**
     * Gets the denial message.
     *
     *
     * 日本語
     * 拒否理由のメッセージを取得する。
     * @return The denial message
     *
     * 拒否理由のメッセージ
     */
    public String getMessage() {
        return message;
    }

    /**
     * Sets the denial message.
     *
     *
     * 日本語
     * 拒否理由のメッセージを設定する。
     * @param message The denial message
     *
     * 拒否理由のメッセージ
     * @return This instance for method chaining
     *
     * 続けてメソッドを呼び出せるよう、このインスタンスを返す
     */
    public Deny setMessage(String message) {
        this.message = message;
        return this;
    }
}
