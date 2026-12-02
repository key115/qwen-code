package com.alibaba.acp.sdk.protocol.domain.agent;

import com.alibaba.acp.sdk.protocol.jsonrpc.Meta;

/**
 * Agent Capabilities Class
 *
 * Describes functional capabilities supported by the agent, such as loading sessions, prompt capabilities, MCP, etc.
 *
 * 日本語
 * エージェントの対応機能。
 *
 * セッションの読み込み、プロンプトで扱えるコンテンツ、MCP など、エージェントが対応する機能を示す。
 */
public class AgentCapabilities extends Meta {
    private Boolean loadSession;
    private PromptCapabilities promptCapabilities;
    private McpCapabilities mcp;
    private Meta sessionCapabilities;

    /**
     * Checks if loading sessions is supported
     *
     *
     * 日本語
     * セッションの読み込みに対応しているかを調べる。
     * @return True if loading sessions is supported, false otherwise
     *
     * セッションの読み込みに対応していれば true、それ以外は false
     */
    public Boolean getLoadSession() {
        return loadSession;
    }

    /**
     * Sets loading session support
     *
     *
     * 日本語
     * セッションの読み込みに対応するかどうかを設定する。
     * @param loadSession Whether loading sessions is supported
     *
     * セッションの読み込みに対応するかどうか
     */
    public void setLoadSession(Boolean loadSession) {
        this.loadSession = loadSession;
    }

    /**
     * Gets the prompt capabilities
     *
     *
     * 日本語
     * 対応するプロンプトの機能を取得する。
     * @return Prompt capabilities object
     *
     * 対応するプロンプトの機能
     */
    public PromptCapabilities getPromptCapabilities() {
        return promptCapabilities;
    }

    /**
     * Sets the prompt capabilities
     *
     *
     * 日本語
     * 対応するプロンプトの機能を設定する。
     * @param promptCapabilities Prompt capabilities object
     *
     * 対応するプロンプトの機能
     */
    public void setPromptCapabilities(PromptCapabilities promptCapabilities) {
        this.promptCapabilities = promptCapabilities;
    }

    /**
     * Gets the MCP capabilities
     *
     *
     * 日本語
     * 対応する MCP 機能を取得する。
     * @return MCP capabilities object
     *
     * 対応する MCP 機能
     */
    public McpCapabilities getMcp() {
        return mcp;
    }

    /**
     * Gets the session capabilities
     *
     *
     * 日本語
     * 対応するセッション機能を取得する。
     * @return Session capabilities object
     *
     * 対応するセッション機能
     */
    public Meta getSessionCapabilities() {
        return sessionCapabilities;
    }

    /**
     * Sets the session capabilities
     *
     *
     * 日本語
     * 対応するセッション機能を設定する。
     * @param sessionCapabilities Session capabilities object
     *
     * 対応するセッション機能
     */
    public void setSessionCapabilities(Meta sessionCapabilities) {
        this.sessionCapabilities = sessionCapabilities;
    }

    /**
     * Prompt Capabilities Class
     *
     * Describes the agent's support capabilities for different types of prompt content, such as images, audio, and embedded context.
     *
     * 日本語
     * プロンプトで扱えるコンテンツ。
     *
     * 画像、音声、埋め込みコンテキストなど、エージェントがプロンプトで受け付けるコンテンツの種類を示す。
     */
    public static class PromptCapabilities extends Meta {
        private Boolean image;
        private Boolean audio;
        private Boolean embeddedContext;

        /**
         * Checks if images are supported
         *
         *
         * 日本語
         * 画像に対応しているかを調べる。
         * @return True if images are supported, false otherwise
         *
         * 画像に対応していれば true、それ以外は false
         */
        public Boolean getImage() {
            return image;
        }

        /**
         * Sets image support
         *
         *
         * 日本語
         * 画像に対応するかどうかを設定する。
         * @param image Whether images are supported
         *
         * 画像に対応するかどうか
         */
        public void setImage(Boolean image) {
            this.image = image;
        }

        /**
         * Checks if audio is supported
         *
         *
         * 日本語
         * 音声に対応しているかを調べる。
         * @return True if audio is supported, false otherwise
         *
         * 音声に対応していれば true、それ以外は false
         */
        public Boolean getAudio() {
            return audio;
        }

        /**
         * Sets audio support
         *
         *
         * 日本語
         * 音声に対応するかどうかを設定する。
         * @param audio Whether audio is supported
         *
         * 音声に対応するかどうか
         */
        public void setAudio(Boolean audio) {
            this.audio = audio;
        }

        /**
         * Checks if embedded context is supported
         *
         *
         * 日本語
         * 埋め込みコンテキストに対応しているかを調べる。
         * @return True if embedded context is supported, false otherwise
         *
         * 埋め込みコンテキストに対応していれば true、それ以外は false
         */
        public Boolean getEmbeddedContext() {
            return embeddedContext;
        }

        /**
         * Sets embedded context support
         *
         *
         * 日本語
         * 埋め込みコンテキストに対応するかどうかを設定する。
         * @param embeddedContext Whether embedded context is supported
         *
         * 埋め込みコンテキストに対応するかどうか
         */
        public void setEmbeddedContext(Boolean embeddedContext) {
            this.embeddedContext = embeddedContext;
        }
    }

    /**
     * MCP Capabilities Class
     *
     * Describes the agent's support capabilities for MCP (Model Context Protocol).
     *
     * 日本語
     * MCP の対応機能。
     *
     * エージェントが MCP（Model Context Protocol）のどの機能に対応しているかを示す。
     */
    public static class McpCapabilities extends Meta {
        private Boolean sse;
        private Boolean mcp;

        /**
         * Checks if SSE is supported
         *
         *
         * 日本語
         * SSEに対応しているかを調べる。
         * @return True if SSE is supported, false otherwise
         *
         * SSEに対応していれば true、それ以外は false
         */
        public Boolean getSse() {
            return sse;
        }

        /**
         * Sets SSE support
         *
         *
         * 日本語
         * SSEに対応するかどうかを設定する。
         * @param sse Whether SSE is supported
         *
         * SSEに対応するかどうか
         */
        public void setSse(Boolean sse) {
            this.sse = sse;
        }

        /**
         * Checks if MCP is supported
         *
         *
         * 日本語
         * MCPに対応しているかを調べる。
         * @return True if MCP is supported, false otherwise
         *
         * MCPに対応していれば true、それ以外は false
         */
        public Boolean getMcp() {
            return mcp;
        }

        /**
         * Sets MCP support
         *
         *
         * 日本語
         * MCPに対応するかどうかを設定する。
         * @param mcp Whether MCP is supported
         *
         * MCPに対応するかどうか
         */
        public void setMcp(Boolean mcp) {
            this.mcp = mcp;
        }
    }
}
