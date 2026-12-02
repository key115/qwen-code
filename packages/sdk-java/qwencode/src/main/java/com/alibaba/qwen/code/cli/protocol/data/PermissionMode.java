package com.alibaba.qwen.code.cli.protocol.data;

/**
 * Represents different permission modes for the CLI.
 *
 *
 * 日本語
 * CLI の権限モードを表す。
 * @author skyfire
 * @version $Id: 0.0.1
 */
public enum PermissionMode {
    /**
     * Default permission mode.
     *
     * 日本語
     * 既定の権限モード。
     */
    DEFAULT("default"),
    /**
     * Plan permission mode.
     *
     * 日本語
     * プランモード。
     */
    PLAN("plan"),
    /**
     * Auto-edit permission mode.
     *
     * 日本語
     * 編集を自動で許可するモード。
     */
    AUTO_EDIT("auto-edit"),
    /**
     * Auto permission mode.
     *
     * 日本語
     * 自動権限モード。
     */
    AUTO("auto"),
    /**
     * YOLO permission mode.
     *
     * 日本語
     * YOLO 権限モード。
     */
    YOLO("yolo");

    private final String value;

    PermissionMode(String value) {
        this.value = value;
    }

    /**
     * Gets the string value of the permission mode.
     *
     *
     * 日本語
     * 権限モードを表す文字列を取得する。
     * @return The string value of the permission mode
     *
     * 権限モードを表す文字列
     */
    public String getValue() {
        return value;
    }

    /**
     * Gets the permission mode from its string value.
     *
     *
     * 日本語
     * 指定の文字列に対応する権限モードを取得する。
     * @param value The string value
     *
     * 権限モードを表す文字列
     * @return The corresponding permission mode
     *
     * 対応する権限モード
     */
    public static PermissionMode fromValue(String value) {
        for (PermissionMode mode : PermissionMode.values()) {
            if (mode.value.equals(value)) {
                return mode;
            }
        }
        throw new IllegalArgumentException("Unknown permission mode: " + value);
    }
}
