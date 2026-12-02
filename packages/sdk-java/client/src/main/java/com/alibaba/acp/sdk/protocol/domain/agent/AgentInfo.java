package com.alibaba.acp.sdk.protocol.domain.agent;

import com.alibaba.acp.sdk.protocol.jsonrpc.Meta;

/**
 * Agent Implementation Information Class
 *
 * Describes the agent's implementation information, such as name, title, and version.
 *
 * 日本語
 * エージェントの実装情報。
 *
 * 実装名、表示名、バージョンなどを保持する。
 */
public class AgentInfo extends Meta {
    private String name;
    private String title;
    private String version;

    /**
     * Gets the implementation name
     *
     *
     * 日本語
     * 実装名を取得する。
     * @return Implementation name
     *
     * 実装名
     */
    public String getName() {
        return name;
    }

    /**
     * Sets the implementation name
     *
     *
     * 日本語
     * 実装名を設定する。
     * @param name Implementation name
     *
     * 実装名
     */
    public void setName(String name) {
        this.name = name;
    }

    /**
     * Gets the implementation title
     *
     *
     * 日本語
     * 実装の表示名を取得する。
     * @return Implementation title
     *
     * 実装の表示名
     */
    public String getTitle() {
        return title;
    }

    /**
     * Sets the implementation title
     *
     *
     * 日本語
     * 実装の表示名を設定する。
     * @param title Implementation title
     *
     * 実装の表示名
     */
    public void setTitle(String title) {
        this.title = title;
    }

    /**
     * Gets the implementation version
     *
     *
     * 日本語
     * 実装のバージョンを取得する。
     * @return Implementation version
     *
     * 実装のバージョン
     */
    public String getVersion() {
        return version;
    }

    /**
     * Sets the implementation version
     *
     *
     * 日本語
     * 実装のバージョンを設定する。
     * @param version Implementation version
     *
     * 実装のバージョン
     */
    public void setVersion(String version) {
        this.version = version;
    }
}
