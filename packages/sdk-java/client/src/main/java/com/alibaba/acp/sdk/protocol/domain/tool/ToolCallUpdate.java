package com.alibaba.acp.sdk.protocol.domain.tool;

import java.util.List;

import com.alibaba.acp.sdk.protocol.domain.content.ToolCallContent;
import com.alibaba.acp.sdk.protocol.jsonrpc.Meta;

// 【補足】このファイルの役割: ツール呼び出し 1 件の情報（ToolCallSessionUpdate / ToolCallUpdateSessionUpdate に展開される）。
// - toolCallId: 呼び出しを識別する ID（開始通知と更新通知を結び付けるキー）
// - title: UI 表示用の説明（例: "Read file foo.ts"）
// - kind: ツールの種類（ToolKind）、status: 実行状態（ToolCallStatus）
// - rawInput / rawOutput: ツールへの生の入力・出力（形がツールごとに違うため Object）
// - locations: 操作対象のファイル位置、content: 表示用の内容（ToolCallContent）
// 更新通知では変化したフィールドだけが入り、それ以外は null になり得る。
public class ToolCallUpdate extends Meta {
    private String toolCallId;
    private String title;
    private ToolKind kind;
    private ToolCallStatus status;
    private Object rawInput;
    private Object rawOutput;
    private List<ToolCallLocation> locations;
    private List<ToolCallContent> content;

    // Getters and setters
    // ゲッターとセッター
    public String getToolCallId() {
        return toolCallId;
    }

    public void setToolCallId(String toolCallId) {
        this.toolCallId = toolCallId;
    }

    public String getTitle() {
        return title;
    }

    public void setTitle(String title) {
        this.title = title;
    }

    public ToolKind getKind() {
        return kind;
    }

    public void setKind(ToolKind kind) {
        this.kind = kind;
    }

    public ToolCallStatus getStatus() {
        return status;
    }

    public void setStatus(ToolCallStatus status) {
        this.status = status;
    }

    public Object getRawInput() {
        return rawInput;
    }

    public void setRawInput(Object rawInput) {
        this.rawInput = rawInput;
    }

    public Object getRawOutput() {
        return rawOutput;
    }

    public void setRawOutput(Object rawOutput) {
        this.rawOutput = rawOutput;
    }

    public List<ToolCallLocation> getLocations() {
        return locations;
    }

    public void setLocations(List<ToolCallLocation> locations) {
        this.locations = locations;
    }

    public List<ToolCallContent> getContent() {
        return content;
    }

    public void setContent(List<ToolCallContent> content) {
        this.content = content;
    }
}
