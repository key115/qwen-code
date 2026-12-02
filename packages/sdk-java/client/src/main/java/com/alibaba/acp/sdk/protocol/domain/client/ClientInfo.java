package com.alibaba.acp.sdk.protocol.domain.client;

import com.alibaba.acp.sdk.protocol.jsonrpc.Meta;

/**
 * Client Information Class
 *
 * Describes basic client information such as name, title, and version.
 *
 * 日本語
 * クライアント情報。
 *
 * クライアント名、表示名、バージョンなどの基本情報を保持する。
 */
public class ClientInfo extends Meta {
    private String name;
    private String title;
    private String version;

    /**
     * Gets the client name
     *
     *
     * 日本語
     * クライアント名を取得する。
     * @return Client name
     *
     * クライアント名
     */
    public String getName() {
        return name;
    }

    /**
     * Sets the client name
     *
     *
     * 日本語
     * クライアント名を設定する。
     * @param name Client name
     *
     * クライアント名
     */
    public void setName(String name) {
        this.name = name;
    }

    /**
     * Gets the client title
     *
     *
     * 日本語
     * クライアントの表示名を取得する。
     * @return Client title
     *
     * クライアントの表示名
     */
    public String getTitle() {
        return title;
    }

    /**
     * Sets the client title
     *
     *
     * 日本語
     * クライアントの表示名を設定する。
     * @param title Client title
     *
     * クライアントの表示名
     */
    public void setTitle(String title) {
        this.title = title;
    }

    /**
     * Gets the client version
     *
     *
     * 日本語
     * クライアントのバージョンを取得する。
     * @return Client version
     *
     * クライアントのバージョン
     */
    public String getVersion() {
        return version;
    }

    /**
     * Sets the client version
     *
     *
     * 日本語
     * クライアントのバージョンを設定する。
     * @param version Client version
     *
     * クライアントのバージョン
     */
    public void setVersion(String version) {
        this.version = version;
    }
}
