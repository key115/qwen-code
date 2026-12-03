package com.alibaba.acp.sdk.protocol.domain.content;

import com.alibaba.acp.sdk.protocol.domain.content.block.ContentBlock;
import com.alibaba.acp.sdk.protocol.jsonrpc.Meta;

// 【補足】このファイルの役割: ツール呼び出し（tool call）に付随して表示する内容を表す。
// ToolCallUpdate（domain/tool/ToolCallUpdate.java）の content リストの要素として、session/update 通知で届く。
// type の値によって使われるフィールドが変わる（TypeScript でいう判別共用体 discriminated union を
// 1 クラスにまとめた形）:
// - "content": content（テキスト等の ContentBlock）
// - "diff": diff（ファイル編集の差分）
// - "terminal": terminalId（クライアント側ターミナルの ID。出力は別途取得）
public class ToolCallContent extends Meta {
    private String type;
    private ContentBlock content;
    private Diff diff;
    private String terminalId;

    // Getters and setters
    // ゲッターとセッター
    public String getType() {
        return type;
    }

    public void setType(String type) {
        this.type = type;
    }

    public ContentBlock getContent() {
        return content;
    }

    public void setContent(ContentBlock content) {
        this.content = content;
    }

    public Diff getDiff() {
        return diff;
    }

    public void setDiff(Diff diff) {
        this.diff = diff;
    }

    public String getTerminalId() {
        return terminalId;
    }

    public void setTerminalId(String terminalId) {
        this.terminalId = terminalId;
    }
}
