package com.alibaba.qwen.code.cli.protocol.data;

/**
 * Configuration for initializing the CLI.
 *
 *
 * 日本語
 * CLI 初期化時の設定。
 * @author skyfire
 * @version $Id: 0.0.1
 */
public class InitializeConfig {
    /**
     * Hooks configuration.
     *
     * 日本語
     * フックの設定。
     */
    String hooks;
    /**
     * SDK MCP servers configuration.
     *
     * 日本語
     * SDK の MCP サーバー設定。
     */
    String sdkMcpServers;
    /**
     * MCP servers configuration.
     *
     * 日本語
     * MCP サーバーの設定。
     */
    String mcpServers;
    /**
     * Agents configuration.
     *
     * 日本語
     * エージェントの設定。
     */
    String agents;

    /**
     * Gets the hooks configuration.
     *
     *
     * 日本語
     * フックの設定を取得する。
     * @return The hooks configuration
     *
     * フックの設定
     */
    public String getHooks() {
        return hooks;
    }

    /**
     * Sets the hooks configuration.
     *
     *
     * 日本語
     * フックの設定を設定する。
     * @param hooks The hooks configuration
     *
     * フックの設定
     */
    public void setHooks(String hooks) {
        this.hooks = hooks;
    }

    /**
     * Gets the SDK MCP servers configuration.
     *
     *
     * 日本語
     * SDK の MCP サーバー設定を取得する。
     * @return The SDK MCP servers configuration
     *
     * SDK の MCP サーバー設定
     */
    public String getSdkMcpServers() {
        return sdkMcpServers;
    }

    /**
     * Sets the SDK MCP servers configuration.
     *
     *
     * 日本語
     * SDK の MCP サーバー設定を設定する。
     * @param sdkMcpServers The SDK MCP servers configuration
     *
     * SDK の MCP サーバー設定
     */
    public void setSdkMcpServers(String sdkMcpServers) {
        this.sdkMcpServers = sdkMcpServers;
    }

    /**
     * Gets the MCP servers configuration.
     *
     *
     * 日本語
     * MCP サーバーの設定を取得する。
     * @return The MCP servers configuration
     *
     * MCP サーバーの設定
     */
    public String getMcpServers() {
        return mcpServers;
    }

    /**
     * Sets the MCP servers configuration.
     *
     *
     * 日本語
     * MCP サーバーの設定を設定する。
     * @param mcpServers The MCP servers configuration
     *
     * MCP サーバーの設定
     */
    public void setMcpServers(String mcpServers) {
        this.mcpServers = mcpServers;
    }

    /**
     * Gets the agents configuration.
     *
     *
     * 日本語
     * エージェントの設定を取得する。
     * @return The agents configuration
     *
     * エージェントの設定
     */
    public String getAgents() {
        return agents;
    }

    /**
     * Sets the agents configuration.
     *
     *
     * 日本語
     * エージェントの設定を設定する。
     * @param agents The agents configuration
     *
     * エージェントの設定
     */
    public void setAgents(String agents) {
        this.agents = agents;
    }
}
