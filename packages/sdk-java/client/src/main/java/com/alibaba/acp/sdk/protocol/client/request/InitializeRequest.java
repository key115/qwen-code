package com.alibaba.acp.sdk.protocol.client.request;

import com.alibaba.acp.sdk.protocol.domain.client.ClientCapabilities;
import com.alibaba.acp.sdk.protocol.domain.client.ClientInfo;
import com.alibaba.acp.sdk.protocol.jsonrpc.Meta;
import com.alibaba.acp.sdk.protocol.jsonrpc.Request;
import com.alibaba.fastjson2.annotation.JSONType;

import static com.alibaba.acp.sdk.protocol.client.request.InitializeRequest.InitializeRequestParams;

/**
 * Initialize Request Class
 *
 * Used to send client initialization information to the agent, including protocol version, client capabilities, and client information.
 *
 * 日本語
 * 初期化要求。
 *
 * プロトコルのバージョン、対応機能、クライアント情報をエージェントに伝える。
 */
@JSONType(typeName = "initialize")
public class InitializeRequest extends Request<InitializeRequestParams> {
    /**
     * Constructs an initialization request with default parameters
     *
     * 日本語
     * 既定のパラメーターで初期化要求を作成する。
     */
    public InitializeRequest() {
        this(new InitializeRequestParams());
    }

    /**
     * Constructs an initialization request with specified parameters
     *
     *
     * 日本語
     * 指定のパラメーターで初期化要求を作成する。
     * @param requestParams Initialization request parameters
     *
     * 初期化要求のパラメーター
     */
    public InitializeRequest(InitializeRequestParams requestParams) {
        super("initialize", requestParams);
    }

    /**
     * Initialize Request Parameters Class
     *
     * Contains initialization information such as protocol version, client capabilities, and client information.
     *
     * 日本語
     * 初期化要求のパラメーター。
     *
     * プロトコルのバージョン、クライアントの対応機能、クライアント情報などを格納する。
     */
    public static class InitializeRequestParams extends Meta {
        private int protocolVersion;
        private ClientCapabilities clientCapabilities = new ClientCapabilities();
        private ClientInfo clientInfo;

        /**
         * Gets the protocol version
         *
         *
         * 日本語
         * プロトコルのバージョン番号を取得する。
         * @return Protocol version number
         *
         * プロトコルのバージョン番号
         */
        public int getProtocolVersion() {
            return protocolVersion;
        }

        /**
         * Sets the protocol version
         *
         *
         * 日本語
         * プロトコルのバージョン番号を設定する。
         * @param protocolVersion Protocol version number
         *
         * プロトコルのバージョン番号
         */
        public void setProtocolVersion(int protocolVersion) {
            this.protocolVersion = protocolVersion;
        }

        /**
         * Gets the client capabilities
         *
         *
         * 日本語
         * クライアントの対応機能を取得する。
         * @return Client capabilities object
         *
         * クライアントの対応機能
         */
        public ClientCapabilities getClientCapabilities() {
            return clientCapabilities;
        }

        /**
         * Sets the client capabilities
         *
         *
         * 日本語
         * クライアントの対応機能を設定する。
         * @param clientCapabilities Client capabilities object
         *
         * クライアントの対応機能
         * @return Current object instance, facilitating method chaining
         *
         * 続けてメソッドを呼び出せるよう、このインスタンスを返す
         */
        public InitializeRequestParams setClientCapabilities(ClientCapabilities clientCapabilities) {
            this.clientCapabilities = clientCapabilities;
            return this;
        }

        /**
         * Gets the client information
         *
         *
         * 日本語
         * クライアントの情報を取得する。
         * @return Client information object
         *
         * クライアントの情報
         */
        public ClientInfo getClientInfo() {
            return clientInfo;
        }

        /**
         * Sets the client information
         *
         *
         * 日本語
         * クライアントの情報を設定する。
         * @param clientInfo Client information object
         *
         * クライアントの情報
         * @return Current object instance, facilitating method chaining
         *
         * 続けてメソッドを呼び出せるよう、このインスタンスを返す
         */
        public InitializeRequestParams setClientInfo(ClientInfo clientInfo) {
            this.clientInfo = clientInfo;
            return this;
        }
    }
}
