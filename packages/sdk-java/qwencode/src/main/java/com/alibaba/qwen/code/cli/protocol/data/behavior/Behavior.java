package com.alibaba.qwen.code.cli.protocol.data.behavior;

import com.alibaba.fastjson2.annotation.JSONType;

/**
 * Base class for behavior objects that define how the CLI should handle requests.
 *
 *
 * 日本語
 * CLI が要求にどう応じるかを定めるオブジェクトの基底クラス。
 * @author skyfire
 * @version $Id: 0.0.1
 */
@JSONType(typeKey = "operation", typeName = "Behavior", seeAlso = {Allow.class, Deny.class})
public class Behavior {
    /**
     * The behavior operation (allow or deny).
     *
     * 日本語
     * 要求に対する判断（allow または deny）。
     */
    Operation behavior;

    /**
     * Gets the behavior operation.
     *
     *
     * 日本語
     * 要求に対する判断を取得する。
     * @return The behavior operation
     *
     * 要求に対する判断
     */
    public Operation getBehavior() {
        return behavior;
    }

    /**
     * Sets the behavior operation.
     *
     *
     * 日本語
     * 要求に対する判断を設定する。
     * @param behavior The behavior operation
     *
     * 要求に対する判断
     */
    public void setBehavior(Operation behavior) {
        this.behavior = behavior;
    }

    /**
     * Represents the type of operation.
     *
     * 日本語
     * 操作に対する判断の種類を表す。
     */
    public enum Operation {
        /**
         * Allow the operation.
         *
         * 日本語
         * 操作を許可する。
         */
        allow,
        /**
         * Deny the operation.
         *
         * 日本語
         * 操作を拒否する。
         */
        deny
    }

    /**
     * Gets the default behavior (deny with message).
     *
     *
     * 日本語
     * 既定の判断（メッセージを添えて拒否）を取得する。
     * @return The default behavior
     *
     * 既定の判断
     */
    public static Behavior defaultBehavior() {
        return denyBehavior();
    }

    public static Behavior denyBehavior() {
        return new Deny().setMessage("Default Behavior Permission denied");
    }
}
