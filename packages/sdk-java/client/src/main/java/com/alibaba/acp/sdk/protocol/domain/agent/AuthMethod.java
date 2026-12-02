package com.alibaba.acp.sdk.protocol.domain.agent;

import com.alibaba.acp.sdk.protocol.jsonrpc.Meta;

/**
 * Authentication Method Class
 *
 * Describes an available authentication method, including ID, name, and description.
 *
 * 日本語
 * 認証方式。
 *
 * 使用可能な認証方式の ID、名前、説明を保持する。
 */
public class AuthMethod extends Meta {
    private String id;
    private String name;
    private String description;

    /**
     * Gets the authentication method ID
     *
     *
     * 日本語
     * 認証方式の IDを取得する。
     * @return Authentication method ID
     *
     * 認証方式の ID
     */
    public String getId() {
        return id;
    }

    /**
     * Sets the authentication method ID
     *
     *
     * 日本語
     * 認証方式の IDを設定する。
     * @param id Authentication method ID
     *
     * 認証方式の ID
     */
    public void setId(String id) {
        this.id = id;
    }

    /**
     * Gets the authentication method name
     *
     *
     * 日本語
     * 認証方式の名前を取得する。
     * @return Authentication method name
     *
     * 認証方式の名前
     */
    public String getName() {
        return name;
    }

    /**
     * Sets the authentication method name
     *
     *
     * 日本語
     * 認証方式の名前を設定する。
     * @param name Authentication method name
     *
     * 認証方式の名前
     */
    public void setName(String name) {
        this.name = name;
    }

    /**
     * Gets the authentication method description
     *
     *
     * 日本語
     * 認証方式の説明を取得する。
     * @return Authentication method description
     *
     * 認証方式の説明
     */
    public String getDescription() {
        return description;
    }

    /**
     * Sets the authentication method description
     *
     *
     * 日本語
     * 認証方式の説明を設定する。
     * @param description Authentication method description
     *
     * 認証方式の説明
     */
    public void setDescription(String description) {
        this.description = description;
    }
}
