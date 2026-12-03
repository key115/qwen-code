package com.alibaba.qwen.code.managedagent.contracts.workspace;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: WorkspaceSelection（contracts/workspace）のテスト。
// API リクエストで「どのワークスペース（workspace_id）の、どの相対ディレクトリ（cwd_relative）で動かすか」を指定する値で、
// parse(json, webShell) は公開 API 形式（snake_case）と Web Shell 形式（camelCase）を読み分ける。
// ワークスペース外への脱出（パストラバーサル）や曖昧なパス・ID を拒否するセキュリティ上重要な検証を行う。
// エラーコードは、ID や形式の誤りが invalid_request、ディレクトリの誤りが invalid_cwd。
class WorkspaceSelectionTest {
    private final ObjectMapper mapper = new ObjectMapper();

    // 【補足】"./services//api/." のような冗長なパスが "services/api" に正規化されること、
    // 公開 API（webShell=false）は snake_case、Web Shell（true）は camelCase のキーで読むことを検証する。
    // "%2e%2e" は URL デコードせず文字どおりのディレクトリ名として扱う（".." とは解釈しない）ことも確認する。
    @Test
    void normalizesPublicAndWebShellDirectories() throws Exception {
        assertThat(parse("""
                {"workspace_id":"ws-a","cwd_relative":"./services//api/."}
                """, false)).isEqualTo(new WorkspaceSelection("ws-a",
                "services/api"));
        assertThat(parse("""
                {"workspaceId":"ws-b","cwdRelative":"./services//api/."}
                """, true)).isEqualTo(new WorkspaceSelection("ws-b", "services/api"));
        assertThat(parse("""
                {"workspace_id":"ws-a","cwd_relative":"./A file/%2e%2e"}
                """, false).cwdRelative()).isEqualTo("A file/%2e%2e");
    }

    // 【補足】JSON を経由せずコンストラクタで直接作る場合も同じ検証・正規化がかかることを検証する。
    //   - パス: 絵文字 1024 個（UTF-16 で 2048 文字）までは可、1025 個は不可。".." での脱出、NEL（\u0085）などの制御文字、
    //     対になっていないサロゲートは invalid_cwd
    //   - ID: 空は不可。ASCII 128 文字までは可。絵文字・空白・パス区切り・NUL 文字・129 文字以上・
    //     不正なサロゲートの並びは invalid_request（parse 経由でも同様に拒否）
    @Test
    void validatesAndNormalizesDirectConstruction() {
        assertThat(new WorkspaceSelection("ws-a", "./services//api/.")
                .cwdRelative()).isEqualTo("services/api");
        assertThat(new WorkspaceSelection("ws-a", "😀".repeat(1024))
                .cwdRelative()).hasSize(2048);
        assertThatThrownBy(() -> new WorkspaceSelection("ws-a", "../etc"))
                .isInstanceOf(ManagedAgentException.class);
        for (String path : new String[] {"😀".repeat(1025), "a\u0085b",
                "a" + Character.MIN_HIGH_SURROGATE}) {
            assertThatThrownBy(() -> new WorkspaceSelection("ws-a", path))
                    .isInstanceOf(ManagedAgentException.class)
                    .extracting(error -> ((ManagedAgentException) error).getCode())
                    .isEqualTo("invalid_cwd");
        }
        assertThatThrownBy(() -> new WorkspaceSelection("", "."))
                .isInstanceOf(ManagedAgentException.class);
        assertThat(new WorkspaceSelection("a".repeat(128), ".").workspaceId())
                .hasSize(128);
        for (String id : new String[] {"ws-😀", "ws a", "ws/../x", "ws\0a",
                "a".repeat(129), "ws-\uD800", "ws-\uDC00",
                "ws-\uD800x", "ws-\uD800\uD800\uDC00"}) {
            assertThatThrownBy(() -> new WorkspaceSelection(id, "."))
                    .isInstanceOf(ManagedAgentException.class)
                    .extracting(error -> ((ManagedAgentException) error).getCode())
                    .isEqualTo("invalid_request");
            JsonNode object = mapper.createObjectNode().put("workspace_id",
                    id);
            assertThatThrownBy(() -> WorkspaceSelection.parse(object,
                    false)).isInstanceOf(ManagedAgentException.class);
        }
    }

    // 【補足】形式の誤りを invalid_request で拒否することを検証する: オブジェクトでない JSON、ID 欠落・null・空、
    // 公開 API なのに camelCase のキー（workspaceId）、未知のフィールド（root で任意の絶対パスを指定しようとする等）。
    @Test
    void rejectsUnknownOrMalformedSelection() throws Exception {
        for (String json : new String[] {
                "null", "{}", "[]", "\"ws-a\"",
                "{\"workspace_id\":null}",
                "{\"workspace_id\":\"\"}",
                "{\"workspaceId\":\"ws-a\"}",
                "{\"workspace_id\":\"ws-a\",\"root\":\"/tmp\"}"
        }) {
            assertThatThrownBy(() -> parse(json, false))
                    .isInstanceOf(ManagedAgentException.class)
                    .extracting(error -> ((ManagedAgentException) error).getCode())
                    .isEqualTo("invalid_request");
        }
    }

    // 【補足】危険・曖昧なディレクトリ指定を invalid_cwd で拒否することを検証する:
    // 空文字、絶対パス、".." を含む、Windows のドライブ指定（C:）、バックスラッシュ、NUL 文字、明示的な null。
    @Test
    void rejectsUnsafeDirectories() throws Exception {
        for (String path : new String[] {
                "", "/etc", "../a", "a/../b", "./C:/secret",
                "C:secret", "a\\b", "a\0b"
        }) {
            String json = mapper.writeValueAsString(
                    mapper.createObjectNode().put("workspace_id", "ws-a")
                            .put("cwd_relative", path));
            assertThatThrownBy(() -> parse(json, false))
                    .isInstanceOf(ManagedAgentException.class)
                    .extracting(error -> ((ManagedAgentException) error).getCode())
                    .isEqualTo("invalid_cwd");
        }
        assertThatThrownBy(() -> parse("""
                {"workspace_id":"ws-a","cwd_relative":null}
                """, false)).isInstanceOf(ManagedAgentException.class)
                .extracting(error -> ((ManagedAgentException) error).getCode())
                .isEqualTo("invalid_cwd");
    }

    // 【補足】JSON 文字列を読み込んで WorkspaceSelection.parse() に渡す短縮ヘルパー。
    private WorkspaceSelection parse(String json, boolean webShell)
            throws Exception {
        JsonNode node = mapper.readTree(json);
        return WorkspaceSelection.parse(node, webShell);
    }
}
