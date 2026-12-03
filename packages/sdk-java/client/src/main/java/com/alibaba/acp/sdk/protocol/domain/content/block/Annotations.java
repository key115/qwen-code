package com.alibaba.acp.sdk.protocol.domain.content.block;

import java.util.List;

import com.alibaba.acp.sdk.protocol.jsonrpc.Meta;

// 【補足】このファイルの役割: ContentBlock（テキスト・画像など）に付ける付加情報（MCP 由来の annotations）。
// - audience: 誰に向けた内容か（"user" / "assistant" の Role のリスト）
// - priority: 重要度（0.0〜1.0 を想定）
// - lastModified: 最終更新日時を表す ISO 8601 文字列
// 表示や LLM への渡し方のヒントであり、SDK 内では値を保持して受け渡すだけ。
public class Annotations extends Meta {
    private List<Role> audience;
    private Double priority;
    private String lastModified;

    // Getters and setters
    // ゲッターとセッター
    public List<Role> getAudience() {
        return audience;
    }

    public void setAudience(List<Role> audience) {
        this.audience = audience;
    }

    public Double getPriority() {
        return priority;
    }

    public void setPriority(Double priority) {
        this.priority = priority;
    }

    public String getLastModified() {
        return lastModified;
    }

    public void setLastModified(String lastModified) {
        this.lastModified = lastModified;
    }

    // Inner class for Role
    // Role を表す内部クラス。
    public static class Role {
        private String role;

        public Role(String role) {
            this.role = role;
        }

        public String getRole() {
            return role;
        }

        public void setRole(String role) {
            this.role = role;
        }
    }
}
