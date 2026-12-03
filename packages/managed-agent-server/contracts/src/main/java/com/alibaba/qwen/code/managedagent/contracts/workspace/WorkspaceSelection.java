package com.alibaba.qwen.code.managedagent.contracts.workspace;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceException;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceRelativePath;
import com.fasterxml.jackson.databind.JsonNode;

import java.util.regex.Pattern;

// 【補足】このファイルの役割: API リクエストで指定された「どの Workspace の、どのディレクトリで作業するか」
// （workspaceId と、Workspace ルートからの相対パス cwdRelative）を検証・正規化して保持する値オブジェクト。
// - server の PublicAgentController（公開 API、snake_case）と WebShellAgentController（Web Shell、camelCase）が
//   parse() でリクエスト JSON から生成する。SessionWorktreeController や persistence の WorkspaceCreationStore は
//   コンストラクタで直接生成する。
// - 不正な値は 400 の ManagedAgentException（invalid_request / invalid_cwd）になる。
public record WorkspaceSelection(String workspaceId, String cwdRelative) {
    // 【補足】workspaceId に許す文字（英数字と . _ : -）と長さ（1〜128 文字）。
    private static final Pattern IDENTIFIER =
            Pattern.compile("[A-Za-z0-9._:-]{1,128}");

    // 【補足】record のコンパクトコンストラクタ。フィールド代入の前に検証し、cwdRelative を正規化した値に置き換える
    // （例: "./services//./api/" → "services/api"。".." を含むパス・絶対パス・空文字・制御文字は invalid_cwd）。
    public WorkspaceSelection {
        if (workspaceId == null || !IDENTIFIER.matcher(workspaceId).matches()) {
            throw invalidRequest();
        }
        if (cwdRelative == null) {
            throw invalidCwd();
        }
        cwdRelative = normalizeCwd(cwdRelative);
    }

    // 【補足】リクエストの workspace オブジェクトを解析する。webShell=true なら camelCase のキー名を使う。
    // 1. オブジェクトでなければ拒否  2. 既知の 2 キー以外があれば拒否（タイプミスを黙って無視しない）
    // 3. ID は文字列必須  4. cwd が省略されたら "."（ルート）  5. cwd が文字列でなければ invalid_cwd
    public static WorkspaceSelection parse(JsonNode workspace,
            boolean webShell) {
        String idKey = webShell ? "workspaceId" : "workspace_id";
        String cwdKey = webShell ? "cwdRelative" : "cwd_relative";
        if (!workspace.isObject()) {
            throw invalidRequest();
        }
        var fields = workspace.fieldNames();
        while (fields.hasNext()) {
            String key = fields.next();
            if (!idKey.equals(key) && !cwdKey.equals(key)) {
                throw invalidRequest();
            }
        }
        JsonNode id = workspace.get(idKey);
        if (id == null || !id.isTextual()) {
            throw invalidRequest();
        }
        JsonNode cwd = workspace.get(cwdKey);
        if (cwd == null) {
            return new WorkspaceSelection(id.textValue(), ".");
        }
        if (!cwd.isTextual()) {
            throw invalidCwd();
        }
        return new WorkspaceSelection(id.textValue(), cwd.textValue());
    }

    private static String normalizeCwd(String value) {
        try {
            return WorkspaceRelativePath.normalize(value);
        } catch (WorkspaceException error) {
            throw invalidCwd();
        }
    }

    private static ManagedAgentException invalidRequest() {
        return new ManagedAgentException(400, "invalid_request",
                "Workspace selection is invalid.");
    }

    private static ManagedAgentException invalidCwd() {
        return new ManagedAgentException(400, "invalid_cwd",
                "Workspace directory must be a relative path.");
    }
}
