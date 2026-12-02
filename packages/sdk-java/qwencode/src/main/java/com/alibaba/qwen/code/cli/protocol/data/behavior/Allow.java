package com.alibaba.qwen.code.cli.protocol.data.behavior;

import java.util.Map;

import com.alibaba.fastjson2.annotation.JSONType;

/**
 * Represents an allow behavior that permits an operation.
 *
 *
 * 日本語
 * 操作を許可する判断を表す。
 * @author skyfire
 * @version $Id: 0.0.1
 */
@JSONType(typeKey = "operation", typeName = "allow")
public class Allow extends Behavior {
    /**
     * Creates a new Allow instance and sets the behavior to allow.
     *
     * 日本語
     * Allow インスタンスを作成し、判断を allow に設定する。
     */
    public Allow() {
        super();
        this.behavior = Operation.allow;
    }
    /**
     * Updated input for the operation.
     *
     * 日本語
     * 操作に使う更新後の入力。
     */
    Map<String, Object> updatedInput;

    /**
     * Gets the updated input.
     *
     *
     * 日本語
     * 更新後の入力を取得する。
     * @return The updated input
     *
     * 更新後の入力
     */
    public Map<String, Object> getUpdatedInput() {
        return updatedInput;
    }

    /**
     * Sets the updated input.
     *
     *
     * 日本語
     * 更新後の入力を設定する。
     * @param updatedInput The updated input
     *
     * 更新後の入力
     * @return This instance for method chaining
     *
     * 続けてメソッドを呼び出せるよう、このインスタンスを返す
     */
    public Allow setUpdatedInput(Map<String, Object> updatedInput) {
        this.updatedInput = updatedInput;
        return this;
    }
}
