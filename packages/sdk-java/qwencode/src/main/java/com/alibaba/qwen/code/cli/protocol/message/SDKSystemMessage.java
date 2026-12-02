package com.alibaba.qwen.code.cli.protocol.message;

import java.util.List;
import java.util.Map;

import com.alibaba.fastjson2.annotation.JSONField;
import com.alibaba.fastjson2.annotation.JSONType;

/**
 * Represents a system message from the SDK.
 *
 *
 * 日本語
 * SDK のシステムメッセージを表す。
 * @author skyfire
 * @version $Id: 0.0.1
 */
@JSONType(typeKey = "type", typeName = "system")
public class SDKSystemMessage extends MessageBase {
    /**
     * The subtype of the system message.
     *
     * 日本語
     * システムメッセージのサブタイプ。
     */
    private String subtype;
    /**
     * The UUID of the message.
     *
     * 日本語
     * メッセージの UUID。
     */
    private String uuid;
    /**
     * The session ID.
     *
     * 日本語
     * セッション ID。
     */
    @JSONField(name = "session_id")
    private String sessionId;
    /**
     * Additional data.
     *
     * 日本語
     * 追加データ。
     */
    private Object data;
    /**
     * Current working directory.
     *
     * 日本語
     * 現在の作業ディレクトリ。
     */
    private String cwd;
    /**
     * List of available tools.
     *
     * 日本語
     * 使用可能なツールの一覧。
     */
    private List<String> tools;
    /**
     * List of MCP servers.
     *
     * 日本語
     * MCP サーバーの一覧。
     */
    @JSONField(name = "mcp_servers")
    private List<McpServer> mcpServers;
    /**
     * Model information.
     *
     * 日本語
     * モデルの情報。
     */
    private String model;
    /**
     * Permission mode.
     *
     * 日本語
     * 権限モード。
     */
    @JSONField(name = "permission_mode")
    private String permissionMode;
    /**
     * Available slash commands.
     *
     * 日本語
     * 使用可能なスラッシュコマンド。
     */
    @JSONField(name = "slash_commands")
    private List<String> slashCommands;
    /**
     * Qwen Code version.
     *
     * 日本語
     * Qwen Code のバージョン。
     */
    @JSONField(name = "qwen_code_version")
    private String qwenCodeVersion;
    /**
     * Output style.
     *
     * 日本語
     * 出力スタイル。
     */
    @JSONField(name = "output_style")
    private String outputStyle;
    /**
     * Available agents.
     *
     * 日本語
     * 利用可能なエージェント。
     */
    private List<String> agents;
    /**
     * Available skills.
     *
     * 日本語
     * 利用可能なスキル。
     */
    private List<String> skills;
    /**
     * Capabilities information.
     *
     * 日本語
     * 対応機能の情報。
     */
    private Map<String, Object> capabilities;
    /**
     * Compact metadata.
     *
     * 日本語
     * 履歴の圧縮に関するメタデータ。
     */
    @JSONField(name = "compact_metadata")
    private CompactMetadata compactMetadata;

    /**
     * Creates a new SDKSystemMessage instance and sets the type to "system".
     *
     * 日本語
     * SDKSystemMessage インスタンスを作成し、メッセージの種類を "system" に設定する。
     */
    public SDKSystemMessage() {
        super();
        this.type = "system";
    }

    /**
     * Gets the subtype of the system message.
     *
     *
     * 日本語
     * システムメッセージのサブタイプを取得する。
     * @return The subtype of the system message
     *
     * システムメッセージのサブタイプ
     */
    public String getSubtype() {
        return subtype;
    }

    /**
     * Sets the subtype of the system message.
     *
     *
     * 日本語
     * システムメッセージのサブタイプを設定する。
     * @param subtype The subtype of the system message
     *
     * システムメッセージのサブタイプ
     */
    public void setSubtype(String subtype) {
        this.subtype = subtype;
    }

    /**
     * Gets the UUID of the message.
     *
     *
     * 日本語
     * メッセージの UUIDを取得する。
     * @return The UUID of the message
     *
     * メッセージの UUID
     */
    public String getUuid() {
        return uuid;
    }

    /**
     * Sets the UUID of the message.
     *
     *
     * 日本語
     * メッセージの UUIDを設定する。
     * @param uuid The UUID of the message
     *
     * メッセージの UUID
     */
    public void setUuid(String uuid) {
        this.uuid = uuid;
    }

    /**
     * Gets the session ID.
     *
     *
     * 日本語
     * セッション IDを取得する。
     * @return The session ID
     *
     * セッション ID
     */
    public String getSessionId() {
        return sessionId;
    }

    /**
     * Sets the session ID.
     *
     *
     * 日本語
     * セッション IDを設定する。
     * @param sessionId The session ID
     *
     * セッション ID
     */
    public void setSessionId(String sessionId) {
        this.sessionId = sessionId;
    }

    /**
     * Gets the additional data.
     *
     *
     * 日本語
     * 追加データを取得する。
     * @return The additional data
     *
     * 追加データ
     */
    public Object getData() {
        return data;
    }

    /**
     * Sets the additional data.
     *
     *
     * 日本語
     * 追加データを設定する。
     * @param data The additional data
     *
     * 追加データ
     */
    public void setData(Object data) {
        this.data = data;
    }

    /**
     * Gets the current working directory.
     *
     *
     * 日本語
     * 現在の作業ディレクトリを取得する。
     * @return The current working directory
     *
     * 現在の作業ディレクトリ
     */
    public String getCwd() {
        return cwd;
    }

    /**
     * Sets the current working directory.
     *
     *
     * 日本語
     * 現在の作業ディレクトリを設定する。
     * @param cwd The current working directory
     *
     * 現在の作業ディレクトリ
     */
    public void setCwd(String cwd) {
        this.cwd = cwd;
    }

    /**
     * Gets the list of available tools.
     *
     *
     * 日本語
     * 使用可能なツールの一覧を取得する。
     * @return The list of available tools
     *
     * 使用可能なツールの一覧
     */
    public List<String> getTools() {
        return tools;
    }

    /**
     * Sets the list of available tools.
     *
     *
     * 日本語
     * 使用可能なツールの一覧を設定する。
     * @param tools The list of available tools
     *
     * 使用可能なツールの一覧
     */
    public void setTools(List<String> tools) {
        this.tools = tools;
    }

    /**
     * Gets the list of MCP servers.
     *
     *
     * 日本語
     * MCP サーバーの一覧を取得する。
     * @return The list of MCP servers
     *
     * MCP サーバーの一覧
     */
    public List<McpServer> getMcpServers() {
        return mcpServers;
    }

    /**
     * Sets the list of MCP servers.
     *
     *
     * 日本語
     * MCP サーバーの一覧を設定する。
     * @param mcpServers The list of MCP servers
     *
     * MCP サーバーの一覧
     */
    public void setMcpServers(List<McpServer> mcpServers) {
        this.mcpServers = mcpServers;
    }

    /**
     * Gets the model information.
     *
     *
     * 日本語
     * モデルの情報を取得する。
     * @return The model information
     *
     * モデルの情報
     */
    public String getModel() {
        return model;
    }

    /**
     * Sets the model information.
     *
     *
     * 日本語
     * モデルの情報を設定する。
     * @param model The model information
     *
     * モデルの情報
     */
    public void setModel(String model) {
        this.model = model;
    }

    /**
     * Gets the permission mode.
     *
     *
     * 日本語
     * 権限モードを取得する。
     * @return The permission mode
     *
     * 権限モード
     */
    public String getPermissionMode() {
        return permissionMode;
    }

    /**
     * Sets the permission mode.
     *
     *
     * 日本語
     * 権限モードを設定する。
     * @param permissionMode The permission mode
     *
     * 権限モード
     */
    public void setPermissionMode(String permissionMode) {
        this.permissionMode = permissionMode;
    }

    /**
     * Gets the available slash commands.
     *
     *
     * 日本語
     * 使用可能なスラッシュコマンドを取得する。
     * @return The available slash commands
     *
     * 使用可能なスラッシュコマンド
     */
    public List<String> getSlashCommands() {
        return slashCommands;
    }

    /**
     * Sets the available slash commands.
     *
     *
     * 日本語
     * 使用可能なスラッシュコマンドを設定する。
     * @param slashCommands The available slash commands
     *
     * 使用可能なスラッシュコマンド
     */
    public void setSlashCommands(List<String> slashCommands) {
        this.slashCommands = slashCommands;
    }

    /**
     * Gets the Qwen Code version.
     *
     *
     * 日本語
     * Qwen Code のバージョンを取得する。
     * @return The Qwen Code version
     *
     * Qwen Code のバージョン
     */
    public String getQwenCodeVersion() {
        return qwenCodeVersion;
    }

    /**
     * Sets the Qwen Code version.
     *
     *
     * 日本語
     * Qwen Code のバージョンを設定する。
     * @param qwenCodeVersion The Qwen Code version
     *
     * Qwen Code のバージョン
     */
    public void setQwenCodeVersion(String qwenCodeVersion) {
        this.qwenCodeVersion = qwenCodeVersion;
    }

    /**
     * Gets the output style.
     *
     *
     * 日本語
     * 出力スタイルを取得する。
     * @return The output style
     *
     * 出力スタイル
     */
    public String getOutputStyle() {
        return outputStyle;
    }

    /**
     * Sets the output style.
     *
     *
     * 日本語
     * 出力スタイルを設定する。
     * @param outputStyle The output style
     *
     * 出力スタイル
     */
    public void setOutputStyle(String outputStyle) {
        this.outputStyle = outputStyle;
    }

    /**
     * Gets the available agents.
     *
     *
     * 日本語
     * 利用可能なエージェントを取得する。
     * @return The available agents
     *
     * 利用可能なエージェント
     */
    public List<String> getAgents() {
        return agents;
    }

    /**
     * Sets the available agents.
     *
     *
     * 日本語
     * 利用可能なエージェントを設定する。
     * @param agents The available agents
     *
     * 利用可能なエージェント
     */
    public void setAgents(List<String> agents) {
        this.agents = agents;
    }

    /**
     * Gets the available skills.
     *
     *
     * 日本語
     * 利用可能なスキルを取得する。
     * @return The available skills
     *
     * 利用可能なスキル
     */
    public List<String> getSkills() {
        return skills;
    }

    /**
     * Sets the available skills.
     *
     *
     * 日本語
     * 利用可能なスキルを設定する。
     * @param skills The available skills
     *
     * 利用可能なスキル
     */
    public void setSkills(List<String> skills) {
        this.skills = skills;
    }

    /**
     * Gets the capabilities information.
     *
     *
     * 日本語
     * 対応機能の情報を取得する。
     * @return The capabilities information
     *
     * 対応機能の情報
     */
    public Map<String, Object> getCapabilities() {
        return capabilities;
    }

    /**
     * Sets the capabilities information.
     *
     *
     * 日本語
     * 対応機能の情報を設定する。
     * @param capabilities The capabilities information
     *
     * 対応機能の情報
     */
    public void setCapabilities(Map<String, Object> capabilities) {
        this.capabilities = capabilities;
    }

    /**
     * Gets the compact metadata.
     *
     *
     * 日本語
     * 履歴の圧縮に関するメタデータを取得する。
     * @return The compact metadata
     *
     * 履歴の圧縮に関するメタデータ
     */
    public CompactMetadata getCompactMetadata() {
        return compactMetadata;
    }

    /**
     * Sets the compact metadata.
     *
     *
     * 日本語
     * 履歴の圧縮に関するメタデータを設定する。
     * @param compactMetadata The compact metadata
     *
     * 履歴の圧縮に関するメタデータ
     */
    public void setCompactMetadata(CompactMetadata compactMetadata) {
        this.compactMetadata = compactMetadata;
    }

    /**
     * Represents MCP server information.
     *
     * 日本語
     * MCP サーバーの情報を表す。
     */
    public static class McpServer {
        /**
         * Server name.
         *
         * 日本語
         * サーバー名。
         */
        private String name;
        /**
         * Server status.
         *
         * 日本語
         * サーバーの状態。
         */
        private String status;

        /**
         * Gets the server name.
         *
         *
         * 日本語
         * サーバー名を取得する。
         * @return The server name
         *
         * サーバー名
         */
        public String getName() {
            return name;
        }

        /**
         * Sets the server name.
         *
         *
         * 日本語
         * サーバー名を設定する。
         * @param name The server name
         *
         * サーバー名
         */
        public void setName(String name) {
            this.name = name;
        }

        /**
         * Gets the server status.
         *
         *
         * 日本語
         * サーバーの状態を取得する。
         * @return The server status
         *
         * サーバーの状態
         */
        public String getStatus() {
            return status;
        }

        /**
         * Sets the server status.
         *
         *
         * 日本語
         * サーバーの状態を設定する。
         * @param status The server status
         *
         * サーバーの状態
         */
        public void setStatus(String status) {
            this.status = status;
        }
    }

    /**
     * Represents compact metadata.
     *
     * 日本語
     * 履歴の圧縮に関するメタデータを表す。
     */
    public static class CompactMetadata {
        /**
         * Trigger information.
         *
         * 日本語
         * 圧縮の契機。
         */
        private String trigger;

        /**
         * Pre-tokens information.
         *
         * 日本語
         * 圧縮前のトークン数。
         */
        @JSONField(name = "pre_tokens")
        private Integer preTokens;

        /**
         * Gets the trigger information.
         *
         *
         * 日本語
         * 圧縮の契機を取得する。
         * @return The trigger information
         *
         * 圧縮の契機
         */
        public String getTrigger() {
            return trigger;
        }

        /**
         * Sets the trigger information.
         *
         *
         * 日本語
         * 圧縮の契機を設定する。
         * @param trigger The trigger information
         *
         * 圧縮の契機
         */
        public void setTrigger(String trigger) {
            this.trigger = trigger;
        }

        /**
         * Gets the pre-tokens information.
         *
         *
         * 日本語
         * 圧縮前のトークン数を取得する。
         * @return The pre-tokens information
         *
         * 圧縮前のトークン数
         */
        public Integer getPreTokens() {
            return preTokens;
        }

        /**
         * Sets the pre-tokens information.
         *
         *
         * 日本語
         * 圧縮前のトークン数を設定する。
         * @param preTokens The pre-tokens information
         *
         * 圧縮前のトークン数
         */
        public void setPreTokens(Integer preTokens) {
            this.preTokens = preTokens;
        }
    }
}
