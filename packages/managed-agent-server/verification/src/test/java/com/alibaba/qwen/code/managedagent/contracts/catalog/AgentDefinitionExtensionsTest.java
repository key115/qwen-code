package com.alibaba.qwen.code.managedagent.contracts.catalog;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: AgentDefinitionExtensions（contracts/catalog）の入力検証を検証するテスト。
// エージェント定義（Agent Definition）には拡張として次の 3 つを載せられる:
//   - skills: 名前・説明・本文（プロンプト）からなるスキル。静的カタログ（skills()）と
//     セッション用カタログ（sessionSkills()）で上限や許可フィールドが異なる
//   - mcp_servers: 使う MCP サーバーを ID・リビジョン・定義ダイジェストで固定（pin）する指定
//   - hook_catalog: フック定義カタログを ID・リビジョン・ダイジェストで固定する指定
// 不正な入力はすべて HTTP 409 / コード "agent_definition_unsupported" / details.field=<該当フィールド> で拒否される。
// 外部から受け取る定義なので、サイズ上限・パス脱出（../）・不正 Unicode・余計なフィールドを厳しく弾くのが目的。
class AgentDefinitionExtensionsTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final Map<String, Object> SKILL = Map.of(
            "name", "评审:review", "description", "Review changes", "body", "Read the diff.");
    private static final Map<String, Object> MCP = Map.of(
            "server_id", "docs", "server_revision", 1, "definition_digest", "a".repeat(64));

    // 【補足】静的スキルについて次を検証する:
    //   1. 本文の前後空白なども含め、入力した内容がそのまま（JSON として同一に）保存される
    //   2. null や空リストは空として扱う
    //   3. ワークスペースに紐づかない定義（第 2 引数 false）ではスキル自体を受け付けない
    //   4. allowed_tools / hooks / model など、副作用を伴う・未対応のオプションが含まれていたら拒否する
    //      （黙って無視すると、利用者はツール制限が効いていると誤解するため）
    @Test
    void staticSkillsKeepTheirOriginalBytesAndNeverApplySideEffectOptions() throws Exception {
        Map<String, Object> skill = new LinkedHashMap<>(SKILL);
        skill.put("body", "  Read the diff.\n");
        skill.put("base_directory", ".qwen/skills/review");
        List<Map<String, Object>> parsed = AgentDefinitionExtensions.skills(List.of(skill), true);
        assertThat(JSON.readTree(AgentDefinitionExtensions.skillsBytes(parsed)))
                .isEqualTo(JSON.valueToTree(List.of(skill)));
        assertThat(AgentDefinitionExtensions.skills(null, false)).isEmpty();
        assertThat(AgentDefinitionExtensions.skills(List.of(), false)).isEmpty();
        assertRefused("skills", () -> AgentDefinitionExtensions.skills(List.of(SKILL), false));
        for (String field : List.of("allowed_tools", "allowedTools", "hooks", "model", "extra")) {
            skill.put(field, "unsupported");
            assertRefused("skills", () -> AgentDefinitionExtensions.skills(List.of(skill), true));
            skill.remove(field);
        }
    }

    // 【補足】静的スキルのサイズ上限が文字数ではなく UTF-8 のバイト数で数えられることを検証する。
    // 例: "界" は UTF-8 で 3 バイトなので、名前は 42 文字（126 バイト）は OK、43 文字（129 バイト）は NG。
    // description は 4096 バイト、body は 32768 バイトちょうどまで OK で、多バイト文字 1 つ追加で NG。
    // カタログ全体についても、件数上限 16、名前の重複禁止、合計サイズの上限（25000 バイト × 2 は超過）を確認する。
    @Test
    void staticSkillLimitsUseUtf8AndValidateTheWholeCatalog() {
        Map<String, Object> skill = new LinkedHashMap<>(SKILL);
        skill.put("name", "界".repeat(42));
        assertThat(AgentDefinitionExtensions.skills(List.of(skill), true)).hasSize(1);
        skill.put("name", "界".repeat(43));
        Map<String, Object> oversizedName = skill;
        assertRefused("skills", () -> AgentDefinitionExtensions.skills(List.of(oversizedName), true));
        for (var limit : Map.of("description", 4096, "body", 32768).entrySet()) {
            skill = new LinkedHashMap<>(SKILL);
            skill.put(limit.getKey(), "a".repeat(limit.getValue()));
            assertThat(AgentDefinitionExtensions.skills(List.of(skill), true)).hasSize(1);
            skill.put(limit.getKey(), "a".repeat(limit.getValue()) + "界");
            Map<String, Object> oversized = skill;
            assertRefused("skills", () -> AgentDefinitionExtensions.skills(List.of(oversized), true));
        }
        List<Map<String, Object>> catalog = new ArrayList<>();
        for (int i = 0; i < 16; i++) {
            catalog.add(Map.of("name", "skill-" + i, "description", "d", "body", "b"));
        }
        assertThat(AgentDefinitionExtensions.skills(catalog, true)).hasSize(16);
        catalog.add(Map.of("name", "overflow", "description", "d", "body", "b"));
        assertRefused("skills", () -> AgentDefinitionExtensions.skills(catalog, true));
        assertRefused("skills", () -> AgentDefinitionExtensions.skills(List.of(SKILL, SKILL), true));
        List<Map<String, Object>> oversizedCatalog = List.of(
                Map.of("name", "a", "description", "d", "body", "x".repeat(25000)),
                Map.of("name", "b", "description", "d", "body", "x".repeat(25000)));
        assertRefused("skills", () -> AgentDefinitionExtensions.skills(oversizedCatalog, true));
    }

    // 【補足】model_invocable（モデルが自発的に呼べるか）/ user_invocable（ユーザーが呼べるか）という
    // 呼び出し可否フラグは、セッション用カタログ（sessionSkills）でのみ受け付け、静的カタログでは拒否することを検証する。
    @ParameterizedTest
    @ValueSource(strings = {"model_invocable", "user_invocable"})
    void invocationFlagsAreOnlyAcceptedOnSessionCatalogs(String field) {
        var skill = new LinkedHashMap<>(SKILL);
        skill.put(field, false);
        assertRefused("skills", () -> AgentDefinitionExtensions.skills(List.of(skill), true));
        assertThat(AgentDefinitionExtensions.sessionSkills(List.of(skill))).containsExactly(skill);
    }

    // 【補足】セッション用カタログは静的カタログより大きい独自の上限を持つことを検証する:
    // 本文 1 件あたり 512KiB まで（+1 バイトで NG）、件数 256 件まで（257 件で NG）、
    // 合計サイズにも上限がある（512KiB の本文 5 件で NG）。呼び出し可否フラグもそのまま保持される。
    @Test
    void sessionCatalogHasSeparateBoundsAndPreservesInvocationPolicy() {
        var skill = new LinkedHashMap<>(SKILL);
        skill.put("body", "x".repeat(512 * 1024));
        skill.put("model_invocable", false);
        skill.put("user_invocable", true);
        assertThat(AgentDefinitionExtensions.sessionSkills(List.of(skill))).containsExactly(skill);
        assertRefused("skills", () -> AgentDefinitionExtensions.skills(List.of(skill), true));
        var oversized = new LinkedHashMap<>(skill);
        oversized.put("body", "x".repeat(512 * 1024 + 1));
        assertRefused("skills", () -> AgentDefinitionExtensions.sessionSkills(List.of(oversized)));
        var catalog = new ArrayList<Map<String, Object>>();
        for (int i = 0; i < 256; i++) {
            catalog.add(Map.of("name", "skill-" + i, "description", "d", "body", "b"));
        }
        assertThat(AgentDefinitionExtensions.sessionSkills(catalog)).hasSize(256);
        catalog.add(Map.of("name", "overflow", "description", "d", "body", "b"));
        assertRefused("skills", () -> AgentDefinitionExtensions.sessionSkills(catalog));
        catalog.clear();
        for (int i = 0; i < 5; i++) {
            var entry = new LinkedHashMap<>(skill);
            entry.put("name", "large-" + i);
            catalog.add(entry);
        }
        assertRefused("skills", () -> AgentDefinitionExtensions.sessionSkills(catalog));
    }

    // 【補足】スキル名として不正なもの（空、空白、スペース・スラッシュ・改行を含む、
    // 対になっていないサロゲート文字 \uD800 ＝ 不正な Unicode）を拒否することを検証する。
    // 名前は文字・数字・_ : . - のみ許可される（AgentDefinitionExtensions.SKILL_NAME）。
    @ParameterizedTest
    @ValueSource(strings = {"", " ", "bad name", "bad/name", "bad\nname", "\uD800"})
    void refusesInvalidSkillNames(String name) {
        Map<String, Object> skill = new LinkedHashMap<>(SKILL);
        skill.put("name", name);
        assertRefused("skills", () -> AgentDefinitionExtensions.skills(List.of(skill), true));
    }

    // 【補足】description と body が空白だけ、または不正な Unicode の場合に拒否することを検証する。
    @ParameterizedTest
    @ValueSource(strings = {"", " ", "\t\n", "\uD800"})
    void refusesBlankOrInvalidUnicodeSkillText(String text) {
        for (String field : List.of("description", "body")) {
            Map<String, Object> skill = new LinkedHashMap<>(SKILL);
            skill.put(field, text);
            assertRefused("skills", () -> AgentDefinitionExtensions.skills(List.of(skill), true));
        }
    }

    // 【補足】base_directory（スキルの基準ディレクトリ）として曖昧・危険なパスを拒否することを検証する。
    // 絶対パス、親ディレクトリへの脱出（..）、. や // を含む非正規形、末尾スラッシュ、バックスラッシュ、
    // Windows のドライブ指定、URL スキーム風、改行や NEL（\u0085）などの制御文字、不正 Unicode。
    // ワークスペース外のファイルを読ませる（パストラバーサル）攻撃を防ぐため。
    @ParameterizedTest
    @ValueSource(strings = {"", "/tmp", "../secret", "a/../b", "a/./b", "./a", "a//b", "a/", "a\\b",
            "C:/tmp", "file:tmp", "a\nfile", "a\u0085file", "\uD800"})
    void refusesAmbiguousOrEscapingSkillDirectories(String directory) {
        Map<String, Object> skill = new LinkedHashMap<>(SKILL);
        skill.put("base_directory", directory);
        assertRefused("skills", () -> AgentDefinitionExtensions.skills(List.of(skill), true));
    }

    // 【補足】MCP サーバーの固定指定（pin）を検証する:
    //   1. snake_case の入力（server_id 等）が camelCase（serverId 等）に変換され、リビジョンは long になる
    //   2. ツールプロファイルが MCP または SHELL のときのみ受け付け、FILES / READ / 未知のプロファイルでは拒否。
    //      MCP プロファイルでは pin が必須（null は拒否）
    //   3. 同じ pin の重複は拒否
    //   4. リビジョンは 1 以上の整数で、JavaScript の安全な整数の最大値（2^53-1 = 9007199254740991）まで。
    //      0・負数・小数・文字列・2^53 は拒否（【推測】JSON を JavaScript/TypeScript 側で読んだときに精度が落ちないようにするため）
    //   5. command のような実行内容そのものを持ち込むフィールドは拒否（定義はダイジェストで固定された登録済みのものだけ）
    @Test
    void mcpPinsSupportOrdinaryShellAndPreserveSafeIntegerRevisions() {
        assertThat(AgentDefinitionExtensions.mcpServers(List.of(MCP), WorkspaceToolProfiles.MCP))
                .containsExactly(Map.of("serverId", "docs", "serverRevision", 1L,
                        "definitionDigest", "a".repeat(64)));
        assertThat(AgentDefinitionExtensions.mcpServers(null, WorkspaceToolProfiles.FILES)).isEmpty();
        assertThat(AgentDefinitionExtensions.mcpServers(List.of(MCP), WorkspaceToolProfiles.SHELL))
                .isEqualTo(AgentDefinitionExtensions.mcpServers(List.of(MCP), WorkspaceToolProfiles.MCP));
        assertThat(AgentDefinitionExtensions.mcpServers(null, WorkspaceToolProfiles.SHELL)).isEmpty();
        assertRefused("mcp_servers", () -> AgentDefinitionExtensions.mcpServers(null, WorkspaceToolProfiles.MCP));
        assertRefused("mcp_servers", () -> AgentDefinitionExtensions.mcpServers(List.of(MCP), WorkspaceToolProfiles.FILES));
        assertRefused("mcp_servers", () -> AgentDefinitionExtensions.mcpServers(List.of(MCP), WorkspaceToolProfiles.READ));
        assertRefused("mcp_servers", () -> AgentDefinitionExtensions.mcpServers(List.of(MCP), "hosted-workspace-shell/2"));
        assertRefused("mcp_servers", () -> AgentDefinitionExtensions.mcpServers(List.of(MCP, MCP), WorkspaceToolProfiles.MCP));
        for (Object revision : List.of(0, -1, 1.5, "1", 9007199254740992L)) {
            Map<String, Object> pin = new LinkedHashMap<>(MCP);
            pin.put("server_revision", revision);
            assertRefused("mcp_servers", () -> AgentDefinitionExtensions.mcpServers(List.of(pin), WorkspaceToolProfiles.MCP));
        }
        Map<String, Object> pin = new LinkedHashMap<>(MCP);
        pin.put("server_revision", 9007199254740991L);
        assertThat(AgentDefinitionExtensions.mcpServers(List.of(pin), WorkspaceToolProfiles.MCP)
                .getFirst().get("serverRevision")).isEqualTo(9007199254740991L);
        pin.put("command", "forbidden");
        assertRefused("mcp_servers", () -> AgentDefinitionExtensions.mcpServers(List.of(pin), WorkspaceToolProfiles.MCP));
    }

    // 【補足】フックカタログの pin はワークスペースに紐づく定義でのみ受け付け、ID・リビジョン・ダイジェストの
    // 識別情報だけを運ぶことを検証する。headers（認証ヘッダーなど秘密情報になり得る）のような余計なフィールドは拒否する。
    @Test
    void hookCatalogsRequireWorkspaceAndOnlyCarryTheDefinitionIdentity() {
        Map<String, Object> pin = new LinkedHashMap<>(Map.of("catalog_id", "review", "catalog_revision", 2,
                "definition_digest", "b".repeat(64)));
        assertThat(AgentDefinitionExtensions.hookCatalog(pin, true))
                .isEqualTo(Map.of("catalogId", "review", "catalogRevision", 2L, "definitionDigest", "b".repeat(64)));
        assertThat(AgentDefinitionExtensions.hookCatalog(null, false)).isNull();
        assertRefused("hook_catalog", () -> AgentDefinitionExtensions.hookCatalog(pin, false));
        pin.put("headers", Map.of("Authorization", "forbidden"));
        assertRefused("hook_catalog", () -> AgentDefinitionExtensions.hookCatalog(pin, true));
    }

    // 【補足】operation が「409 / agent_definition_unsupported / details.field=field」の ManagedAgentException で
    // 失敗することを確認する共通アサーション。API クライアントがどのフィールドが原因か分かることを保証する。
    private static void assertRefused(String field, Runnable operation) {
        assertThatThrownBy(operation::run).isInstanceOfSatisfying(ManagedAgentException.class, error -> {
            assertThat(error.getStatus()).isEqualTo(409);
            assertThat(error.getCode()).isEqualTo("agent_definition_unsupported");
            assertThat(error.getDetails()).containsEntry("field", field);
        });
    }
}
