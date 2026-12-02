package com.alibaba.acp.sdk.protocol.agent.response;

import java.util.List;

import com.alibaba.acp.sdk.protocol.domain.agent.AgentCapabilities;
import com.alibaba.acp.sdk.protocol.domain.agent.AgentInfo;
import com.alibaba.acp.sdk.protocol.domain.agent.AuthMethod;
import com.alibaba.acp.sdk.protocol.jsonrpc.Response;

import static com.alibaba.acp.sdk.protocol.agent.response.InitializeResponse.InitializeResponseResult;

/**
 * Initialize Response Class
 *
 * Represents the agent's response to the client's initialization request, containing agent capability information, authentication methods, etc.
 *
 * 日本語
 * 初期化要求への応答。
 *
 * クライアントの初期化要求に対してエージェントが返す、対応機能や認証方式などの情報を表す。
 */
public class InitializeResponse extends Response<InitializeResponseResult> {
    /**
     * Initialize Response Result Class
     *
     * Contains initialization response data such as protocol version, agent capabilities, agent information, and authentication methods.
     *
     * 日本語
     * 初期化応答の結果。
     *
     * プロトコルのバージョン、エージェントの対応機能と実装情報、認証方式などを格納する。
     */
    public static class InitializeResponseResult {
        private int protocolVersion;
        private AgentCapabilities agentCapabilities;
        private AgentInfo agentInfo;
        private List<AuthMethod> authMethods;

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
         * Gets the agent capabilities
         *
         *
         * 日本語
         * エージェントの対応機能を取得する。
         * @return Agent capabilities object
         *
         * エージェントの対応機能
         */
        public AgentCapabilities getAgentCapabilities() {
            return agentCapabilities;
        }

        /**
         * Sets the agent capabilities
         *
         *
         * 日本語
         * エージェントの対応機能を設定する。
         * @param agentCapabilities Agent capabilities object
         *
         * エージェントの対応機能
         */
        public void setAgentCapabilities(AgentCapabilities agentCapabilities) {
            this.agentCapabilities = agentCapabilities;
        }

        /**
         * Gets the agent information
         *
         *
         * 日本語
         * エージェントの情報を取得する。
         * @return Agent information object
         *
         * エージェントの情報
         */
        public AgentInfo getAgentInfo() {
            return agentInfo;
        }

        /**
         * Sets the agent information
         *
         *
         * 日本語
         * エージェントの情報を設定する。
         * @param agentInfo Agent information object
         *
         * エージェントの情報
         */
        public void setAgentInfo(AgentInfo agentInfo) {
            this.agentInfo = agentInfo;
        }

        /**
         * Gets the authentication method list
         *
         *
         * 日本語
         * 利用可能な認証方式の一覧を取得する。
         * @return Authentication method list
         *
         * 利用可能な認証方式の一覧
         */
        public List<AuthMethod> getAuthMethods() {
            return authMethods;
        }

        /**
         * Sets the authentication method list
         *
         *
         * 日本語
         * 利用可能な認証方式の一覧を設定する。
         * @param authMethods Authentication method list
         *
         * 利用可能な認証方式の一覧
         */
        public void setAuthMethods(List<AuthMethod> authMethods) {
            this.authMethods = authMethods;
        }
    }
}
