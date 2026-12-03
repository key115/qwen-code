package com.alibaba.qwen.code.managedagent.catalog;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.StoredResource;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellSkill;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.ExtensionPackageRepository;
import com.alibaba.qwen.code.managedagent.repository.ManagedAgentDefinitionStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionSkills;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: ManagedSessionResourcesService（control-plane の catalog パッケージ）の単体テスト。
// このサービスは、セッションが使うスキル・コマンド・MCP サーバーを保存済みの記録（拡張機能の構成バンドル、
// MCP 設定記録、カタログ）からたどって組み立て、診断用 JSON（ManagedDiagnosticsController 経由）として返す。
// テストの組み立て方:
//   - 記録ストア（ManagedExtensionRecordStore）はモックで、記録本体はフィールド resources（Map）に
//     resource() ヘルパーで登録する。readCommittedResource() は resourceId でこの Map を引く。
//   - latest() で「最新の構成記録」、selection() で MCP 選択設定、history() で MCP 設定記録の履歴を差し替える。
// 主に検証する性質: 秘密情報（PRIVATE...）を出さない / 失敗した新しい操作より最後に有効だったバンドルを使う /
// 件数・バイト数の上限を超えたらエラーではなく partial（部分的）と印を付ける / 権限チェックが先。
class ManagedSessionResourcesServiceTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String DIGEST = "b".repeat(64);
    private final ManagedAgentService sessions = mock(ManagedAgentService.class);
    private final ManagedSessionSkills skills = mock(ManagedSessionSkills.class);
    private final ManagedAgentDefinitionStore definitions = mock(ManagedAgentDefinitionStore.class);
    private final ManagedExtensionRecordStore records = mock(ManagedExtensionRecordStore.class);
    private final SessionRecord session = mock(SessionRecord.class);
    private final Map<String, StoredResource> resources = new LinkedHashMap<>();
    private final ManagedSessionResourcesService service = new ManagedSessionResourcesService(sessions, skills, definitions, records, JSON);

    // 【補足】既定の前提: actor はセッションを閲覧でき、ワークスペースが紐付き、スキル・構成記録・MCP 記録は
    // いずれも空。readCommittedResource() は resources に登録済みの記録を返し、未登録なら 409 resource_missing
    // を投げる（「記録が参照しているのに本体が無い」状況を再現するため）。
    // 257 は MCP 記録の読み出し上限 256 件 + 1 件（上限超えを検知するための番兵）。
    @BeforeEach
    void reader() {
        when(sessions.requireReadableSession("tenant", "actor", "session")).thenReturn(session);
        when(session.workspace()).thenReturn(mock(ContextBinding.class));
        when(session.toolProfile()).thenReturn("hosted-workspace-shell/1");
        when(skills.effective(session)).thenReturn(List.of());
        when(records.diagnosticConfigRef("tenant", "session")).thenReturn(Optional.empty());
        when(records.diagnosticMcpRecordRefs("tenant", "session", 257)).thenReturn(List.of());
        when(records.diagnosticReadRevision("tenant", "session")).thenReturn("9999999999999999");
        when(records.readCommittedResource(eq("tenant"), eq("session"), any())).thenAnswer(invocation -> {
            JsonNode ref = invocation.getArgument(2);
            StoredResource resource = resources.get(ref.path("resourceId").asText());
            if (resource == null) {
                throw new ManagedAgentException(409, "resource_missing", "Unavailable");
            }
            return resource;
        });
    }

    // 【補足】有効（active）なバンドルがあるときの基本形。結果の skills には次の 3 つが順に入る。
    //   0: ベースのスキル（モデルだけが呼べる model-only）
    //   1: 拡張機能パッケージのスキル（extensionId 付き）
    //   2: 拡張機能のコマンド（kind=command、利用者が呼べる）
    // 拡張機能由来の MCP サーバーは origin=extension、まだ接続状態が分からないので liveState/discovery は unknown。
    // body・prompt・command などの中身や内部参照（contributionsRef 等）が出力に含まれないことも確認する。
    @Test
    void includesBaseModelOnlySkillsAndActiveExtensionSkillsAndCommandsWithoutPrivateContent() throws Exception {
        when(skills.effective(session)).thenReturn(List.of(Map.of("name", "model-only", "description", "Base",
                "body", "PRIVATE-BODY", "model_invocable", true, "user_invocable", false)));
        ObjectNode contributions = JSON.createObjectNode();
        contributions.putArray("skills").addObject().put("name", "package-skill").put("description", "Package")
                .put("body", "PRIVATE-PACKAGE").put("model_invocable", false).put("user_invocable", true);
        contributions.putArray("commands").addObject().put("name", "build").put("description", "Command")
                .put("prompt", "PRIVATE-PROMPT").put("modelInvocable", true);
        contributions.putObject("mcpServers").putObject("search").put("command", "PRIVATE-COMMAND");
        ObjectNode contributionRef = contributions(contributions);
        ObjectNode bundle = bundle(1);
        bundle.withArray("packages").addObject().set("pin", JSON.createObjectNode().put("extensionId", "package"));
        ((ObjectNode) bundle.path("packages").get(0)).set("contributionsRef", contributionRef);
        bundle.withArray("mcpServers").add(pin("package:search"));
        latest(config(1, 1, "active", null, resource("managed-extension-config-bundle", bundle), null));
        var result = get();
        assertThat(result.path("availability").asText()).isEqualTo("available");
        assertThat(result.path("readRevision").asText()).isEqualTo("9999999999999999");
        assertThat(result.path("skills")).hasSize(3);
        assertThat(result.at("/skills/0/modelInvocable").asBoolean()).isTrue();
        assertThat(result.at("/skills/0/userInvocable").asBoolean()).isFalse();
        assertThat(result.at("/skills/1/modelInvocable").asBoolean()).isFalse();
        assertThat(result.at("/skills/1/extensionId").asText()).isEqualTo("package");
        assertThat(result.at("/skills/2/kind").asText()).isEqualTo("command");
        assertThat(result.at("/skills/2/userInvocable").asBoolean()).isTrue();
        assertThat(result.at("/servers/0/origin").asText()).isEqualTo("extension");
        assertThat(result.at("/servers/0/liveState").asText()).isEqualTo("unknown");
        assertThat(result.at("/servers/0/discovery/tools").asText()).isEqualTo("unknown");
        assertThat(result.toString()).doesNotContain("PRIVATE", "contributionsRef", "definitionDigest", "assetRoot");
    }

    // 【補足】最初のバンドルがまだ準備中（preparing）の間、installedSkills() は空の Optional を返す。
    // 「インストール済みスキルは 0 件」ではなく「まだ分からない」を意味し、呼び出し側
    // （ManagedSkillCatalogService）はセッション作成時の初期スキル選択を表示し続けられる。
    @Test
    void firstPreparingBundleKeepsTheInitialSkillSelectionVisible() throws Exception {
        when(session.tenantId()).thenReturn("tenant");
        when(session.sessionId()).thenReturn("session");
        latest(config(1, 1, "preparing", null, null, resource("managed-extension-config-bundle", bundle(0))));
        assertThat(service.installedSkills(session)).isEmpty();
    }

    // 【補足】有効なバンドルのうち、セッションのスキル一覧（installedSkills / スラッシュコマンド用カタログ）に
    // 入るのはスキルだけで、コマンド（commands）は入らないことを確認する。
    // 実物の ManagedSkillCatalogService を組み立てて、カタログ API 側の結果でも同じになることを見る。
    @Test
    void activeBundleCommandsAreNotSessionSkills() throws Exception {
        when(session.tenantId()).thenReturn("tenant");
        when(session.sessionId()).thenReturn("session");
        var data = JSON.createObjectNode();
        data.putArray("skills").addObject().put("name", "package-skill").put("description", "Package")
                .put("user_invocable", true);
        data.putArray("commands").addObject().put("name", "build").put("description", "Command")
                .put("modelInvocable", true);
        var bundle = bundle(1);
        var member = bundle.withArray("packages").addObject();
        member.putObject("pin").put("extensionId", "package");
        member.set("contributionsRef", contributions(data));
        latest(config(1, 1, "active", null, resource("managed-extension-config-bundle", bundle), null));
        assertThat(service.installedSkills(session)).hasValue(List.of(new WebShellSkill("package-skill", "Package")));
        var packages = mock(ExtensionPackageRepository.class);
        var catalog = new ManagedSkillCatalogService(sessions, skills, service, packages, JSON);
        assertThat(catalog.get("tenant", "actor", "session").skills())
                .containsExactly(new WebShellSkill("package-skill", "Package"));
    }

    // 【補足】有効なバンドルが存在すれば、それが初期スキル選択（initialSelection）を完全に置き換えることの確認。
    // 1. 最初のバンドル: 利用者が呼べる suite:review だけが表示される（user_invocable=false の suite:private は除外）。
    // 2. 空のバンドル（revision 2）に更新: 一覧は空になり、初期選択やパッケージリポジトリへ戻って補うことはしない。
    // 「空」と「未確定」を区別しないと、削除したはずのスキルが初期選択から復活してしまう。
    @Test
    void activeBundlesReplaceInitialPinsInTheSlashCatalogEvenWhenEmpty() throws Exception {
        when(session.tenantId()).thenReturn("tenant");
        when(session.sessionId()).thenReturn("session");
        var packages = mock(ExtensionPackageRepository.class);
        var catalog = new ManagedSkillCatalogService(sessions, skills, service, packages, JSON);
        var data = JSON.createObjectNode();
        var contents = data.putArray("skills");
        contents.addObject().put("name", "suite:review").put("description", "New review").put("user_invocable", true);
        contents.addObject().put("name", "suite:private").put("description", "Internal").put("user_invocable", false);
        data.putArray("commands");
        var bundle = bundle(1);
        var member = bundle.withArray("packages").addObject();
        member.putObject("pin").put("extensionId", "suite");
        member.set("contributionsRef", contributions(data));
        var active = resource("managed-extension-config-bundle", bundle);
        var first = config(1, 1, "active", null, active, null);
        latest(first);
        assertThat(catalog.get("tenant", "actor", "session").skills()).containsExactly(new WebShellSkill("suite:review", "New review"));

        latest(config(2, 2, "active", resource("managed-config_install", first), resource("managed-extension-config-bundle", bundle(2)), active));
        assertThat(catalog.get("tenant", "actor", "session").skills()).isEmpty();
        verify(skills, never()).initialSelection(any(), any());
        verifyNoInteractions(packages);
    }

    // 【補足】最新の構成記録（revision 2）が失敗（failed）している場合、その記録が持つ previousBundleRef
    // （wrong）を信用せず、previousRecordRef をたどって最後に active だった記録（revision 1）のバンドルを使う。
    // 結果は activeOperationPhase=failed を示しつつ、activeConfigRevision=1・サーバー "active" の状態を返す。
    @Test
    void usesTheLastActiveBundleInsteadOfANewerFailedOperationsPreviousBundle() throws Exception {
        ObjectNode active = bundle(1);
        active.withArray("independentMcpSelections").add(pin("active").put("state", "disabled"));
        ObjectNode activeRef = resource("managed-extension-config-bundle", active);
        ObjectNode committed = resource("managed-config_install", config(1, 1, "active", null, activeRef, null));
        ObjectNode wrong = bundle(2);
        wrong.withArray("independentMcpSelections").add(pin("wrong").put("state", "enabled"));
        latest(config(2, 2, "failed", committed, null, resource("managed-extension-config-bundle", wrong)));
        var result = get();
        assertThat(result.path("activeOperationPhase").asText()).isEqualTo("failed");
        assertThat(result.path("activeConfigRevision").asInt()).isEqualTo(1);
        assertThat(result.at("/servers/0/serverId").asText()).isEqualTo("active");
        assertThat(result.at("/servers/0/selectionState").asText()).isEqualTo("disabled");
        assertThat(result.toString()).doesNotContain("wrong");
    }

    // 【補足】独立 MCP 選択（independentMcpSelections）の件数上限の境界値テスト。
    // 有効 32 件 + 削除済みの墓標（tombstone、state=removed）64 件 = 96 件までは complete、
    // 墓標が 65 件（計 97 件）になると不正なリソース（invalid_resource）として partial になる。
    @Test
    void boundsRetainedTombstonesInIndependentSelections() throws Exception {
        ObjectNode active = bundle(1);
        addSelections(active, 32, 64);
        ObjectNode activeRef = resource("managed-extension-config-bundle", active);
        latest(config(1, 1, "active", null, activeRef, null));
        assertThat(get().path("configCoverage").asText()).isEqualTo("complete");

        ObjectNode overfilled = bundle(1);
        addSelections(overfilled, 32, 65);
        ObjectNode overfilledRef = resource("managed-extension-config-bundle", overfilled);
        latest(config(1, 1, "active", null, overfilledRef, null));
        JsonNode rejected = get();
        assertThat(rejected.path("configCoverage").asText()).isEqualTo("partial");
        assertThat(rejected.path("coverageReasons").toString()).contains("invalid_resource");
    }

    // 【補足】構成記録の連鎖（previousRecordRef で過去へたどるリンクリスト）の長さ上限 64 件の境界値テスト。
    // 1. preparing / failed を交互に 64 件つないだ連鎖は最後までたどれるので complete。
    // 2. 先頭に 65 件目を足すと上限を超え、configuration_history_limit で partial になる。
    //    このとき有効なバンドルを推測で作らず、activeConfigRevision は null のままにする。
    @Test
    void boundsTheConfigurationChainAndDoesNotInventAnActiveBundle() throws Exception {
        ObjectNode activeRef = resource("managed-extension-config-bundle", bundle(0));
        ObjectNode previous = null;
        for (int revision = 1; revision <= 64; revision++) {
            ObjectNode record = config(revision, 1, revision % 2 == 1 ? "preparing" : "failed", previous, null, activeRef);
            String operation = "12345678-1234-4234-8234-" + String.format("%012d", (revision + 1) / 2);
            record.put("operationId", operation).put("phaseOperationId", operation);
            record.withObject("/command").put("operationId", operation);
            previous = resource("managed-config_install", record);
        }
        when(records.diagnosticConfigRef("tenant", "session")).thenReturn(Optional.of(previous));
        assertThat(get().path("configCoverage").asText()).isEqualTo("complete");
        latest(config(65, 1, "preparing", previous, null, activeRef));
        var bounded = get();
        assertThat(bounded.path("configCoverage").asText()).isEqualTo("partial");
        assertThat(bounded.path("activeConfigRevision").isNull()).isTrue();
        assertThat(bounded.path("coverageReasons").toString()).contains("configuration_history_limit");
    }

    // 【補足】MCP サーバーの「直近の試行」と「公開済みカタログ」を分けて報告することの確認。
    // 1. 履歴 = [失敗した試行（revision 2）, 公開済み（revision 1）]: attempt* は 2・failed・outcome_unknown、
    //    カタログ側（serverRevision/catalogRevision）は 1 のまま。カタログは古い試行のものなので
    //    historical=true・discovery=stale。inputSchema や headers などの中身は出さない。
    // 2. 履歴を公開済みだけにすると discovery=complete。
    // 3. 公開済み記録を released（解放済み）にすると再び stale。
    // 4. 選択設定で state=removed にすると selectionState=removed がそのまま反映される。
    @Test
    void separatesARecentFailedAttemptFromThePublishedCatalogAndHonorsSelectionAndRelease() throws Exception {
        selection(pin("server").put("state", "enabled"));
        ObjectNode catalog = catalog(1);
        ObjectNode published = configuration(1, resource("managed-mcp-catalog", catalog));
        ObjectNode failed = configuration(2, null);
        failed.withObject("/run").put("state", "failed").put("execution", "outcome_unknown");
        failed.put("serverRevision", 2);
        failed.withObject("/run/definition").put("definitionRevision", 2);
        history(failed, published);
        JsonNode result = get();
        assertThat(result.at("/servers/0/attemptRevision").asInt()).isEqualTo(2);
        assertThat(result.at("/servers/0/attemptServerRevision").asInt()).isEqualTo(2);
        assertThat(result.at("/servers/0/serverRevision").asInt()).isEqualTo(1);
        assertThat(result.at("/servers/0/catalogServerRevision").asInt()).isEqualTo(1);
        assertThat(result.at("/servers/0/lastAttemptState").asText()).isEqualTo("failed");
        assertThat(result.at("/servers/0/lastExecutionState").asText()).isEqualTo("outcome_unknown");
        assertThat(result.at("/servers/0/catalogRevision").asInt()).isEqualTo(1);
        assertThat(result.at("/servers/0/historical").asBoolean()).isTrue();
        assertThat(result.at("/servers/0/discovery/tools").asText()).isEqualTo("stale");
        assertThat(result.at("/servers/0/tools/0/name").asText()).isEqualTo("search");
        assertThat(result.toString()).doesNotContain("PRIVATE", "inputSchema", "arguments", "headers");
        history(published);
        assertThat(get().at("/servers/0/discovery/tools").asText()).isEqualTo("complete");
        published.put("releaseState", "released");
        history(published);
        assertThat(get().at("/servers/0/discovery/tools").asText()).isEqualTo("stale");
        selection(pin("server").put("state", "removed"));
        assertThat(get().at("/servers/0/selectionState").asText()).isEqualTo("removed");
    }

    // 【補足】hosted-mcp-settings（MCP 選択設定）の有効件数上限 32 件の境界値テスト。
    // 有効 32 件 + 墓標 1 件は受理（33 件すべて表示）。有効が 33 件になると設定全体を不正として扱い、
    // servers は空・availability/configCoverage は partial になる（一部だけ表示して誤解させない）。
    @Test
    void readsThirtyTwoLiveSelectionsPlusRetainedTombstonesAndRejectsAnOverfilledLiveCount() throws Exception {
        ObjectNode settings = JSON.createObjectNode().put("kind", "hosted-mcp-settings");
        ArrayNode servers = settings.putArray("servers");
        for (int index = 0; index < 32; index++) {
            servers.add(pin("live-" + index).put("state", "disabled"));
        }
        servers.add(pin("tombstone").put("state", "removed"));
        latest(settings);
        var accepted = get();
        assertThat(accepted.path("availability").asText()).isEqualTo("available");
        assertThat(accepted.path("servers")).hasSize(33);

        servers.add(pin("live-32").put("state", "disabled"));
        latest(settings);
        var rejected = get();
        assertThat(rejected.path("availability").asText()).isEqualTo("partial");
        assertThat(rejected.path("configCoverage").asText()).isEqualTo("partial");
        assertThat(rejected.path("coverageReasons").toString()).contains("invalid_resource");
        assertThat(rejected.path("servers")).isEmpty();
    }

    // 【補足】MCP 記録が上限 256 件を超えて返ってきた場合（257 件目 = 番兵 sentinel）の扱い。
    // 履歴は途中で切れているので historyCoverage=partial とし、最新の試行状態（attempt* など）は
    // 「分からない」として null にする。番兵の記録本体は読まない（読み出し量を上限内に抑えるため）。
    @Test
    void marksAHistoryWindowHistoricalAndDoesNotReadTheSentinel() throws Exception {
        selection(pin("server").put("state", "enabled"));
        ObjectNode published = configuration(1, resource("managed-mcp-catalog", catalog(1)));
        ObjectNode ref = resource("managed-mcp_configuration", published);
        List<JsonNode> refs = new ArrayList<>(java.util.Collections.nCopies(256, ref));
        ObjectNode sentinel = resource("managed-mcp_configuration", configuration(257, null));
        refs.add(sentinel);
        when(records.diagnosticMcpRecordRefs("tenant", "session", 257)).thenReturn(refs);
        var result = get();
        assertThat(result.path("historyCoverage").asText()).isEqualTo("partial");
        for (String field : List.of("attemptRevision", "attemptServerRevision", "lastAttemptState", "lastExecutionState", "releaseState")) {
            assertThat(result.at("/servers/0/" + field).isNull()).isTrue();
        }
        assertThat(result.at("/servers/0/historical").asBoolean()).isTrue();
        assertThat(result.at("/servers/0/discovery/tools").asText()).isEqualTo("stale");
        verify(records, never()).readCommittedResource("tenant", "session", sentinel);
    }

    // 【補足】読み出し上限（8MiB）と出力上限（1MiB）を UTF-8 のバイト数で数えることの確認。
    // 1. byteLength が 8MiB+1 の構成記録は本体を読まずに resource_read_limit で partial とする。
    // 2. "界"（UTF-8 で 3 バイト）× 1365 の説明を持つスキル 256 件で出力を膨らませる。文字数でなくバイト数で
    //    数えないと 1MiB を超えてしまう。スキル一覧を切り詰め（outputTruncated=true）、1MiB 以内に収める。
    //    切り詰めたのはスキルだけなので、MCP 履歴は complete のまま、試行状態も残る。
    @Test
    void enforcesReadAndOutputBudgetsInUtf8Bytes() throws Exception {
        ObjectNode oversized = resource("managed-config_install", JSON.createObjectNode());
        oversized.put("byteLength", 8 * 1024 * 1024 + 1);
        when(records.diagnosticConfigRef("tenant", "session")).thenReturn(Optional.of(oversized));
        var limited = get();
        assertThat(limited.path("coverageReasons").toString()).contains("resource_read_limit");
        verify(records, never()).readCommittedResource("tenant", "session", oversized);
        selection(pin("server").put("state", "enabled"));
        List<Map<String, Object>> catalog = new ArrayList<>();
        for (int index = 0; index < 256; index++) {
            catalog.add(Map.of("name", "skill-" + index, "description", "界".repeat(1365), "body", "a"));
        }
        when(skills.effective(session)).thenReturn(catalog);
        history(configuration(1, resource("managed-mcp-catalog", catalog(1))));
        var truncated = get();
        assertThat(JSON.writeValueAsBytes(truncated).length).isLessThanOrEqualTo(1024 * 1024);
        assertThat(truncated.path("outputTruncated").asBoolean()).isTrue();
        assertThat(truncated.path("availability").asText()).isEqualTo("partial");
        assertThat(truncated.path("configCoverage").asText()).isEqualTo("partial");
        assertThat(truncated.path("historyCoverage").asText()).isEqualTo("complete");
        assertThat(truncated.at("/servers/0/lastAttemptState").asText()).isEqualTo("settled");
        assertThat(truncated.at("/servers/0/releaseState").asText()).isEqualTo("active");
    }

    // 【補足】MCP カタログのツール一覧（capability）を切り詰めた場合は、前のテストと違って履歴に関する主張も
    // 取り下げる: historyCoverage=partial、試行状態は null、discovery は stale。
    // ツール一覧が欠けているのに「探索完了・履歴完全」と表示すると誤解を招くため。
    @Test
    void capabilityOutputTruncationRemovesClaimsAboutCompleteHistory() throws Exception {
        selection(pin("server").put("state", "enabled"));
        ObjectNode catalog = catalog(1);
        for (int index = 0; index < 256; index++) {
            catalog.withArray("tools").addObject().put("name", "tool-" + index).put("description", "界".repeat(1365));
        }
        history(configuration(1, resource("managed-mcp-catalog", catalog)));
        var truncated = get();
        assertThat(JSON.writeValueAsBytes(truncated).length).isLessThanOrEqualTo(1024 * 1024);
        assertThat(truncated.path("outputTruncated").asBoolean()).isTrue();
        assertThat(truncated.path("historyCoverage").asText()).isEqualTo("partial");
        for (String field : List.of("attemptRevision", "attemptServerRevision", "lastAttemptState", "lastExecutionState", "releaseState")) {
            assertThat(truncated.at("/servers/0/" + field).isNull()).isTrue();
        }
        assertThat(truncated.at("/servers/0/discovery/tools").asText()).isEqualTo("stale");
    }

    // 【補足】2 点を確認する。
    // - 閲覧できない actor（denied）なら 404 を返し、スキル・定義・記録の読み出しを一切行わない。
    // - 何も無いセッションは available（空の一覧）、ワークスペースが無いセッションは unsupported と区別する。
    @Test
    void authorizesBeforeReadingAndDistinguishesUnsupportedFromAnEmptyInventory() {
        when(sessions.requireReadableSession("tenant", "denied", "session"))
                .thenThrow(new ManagedAgentException(404, "session_not_found", "Not found"));
        assertThatThrownBy(() -> service.get("tenant", "denied", "session"))
                .hasFieldOrPropertyWithValue("code", "session_not_found");
        verifyNoInteractions(skills, definitions);
        verify(records, never()).diagnosticReadRevision(any(), any());
        assertThat(get().path("availability").asText()).isEqualTo("available");
        when(session.workspace()).thenReturn(null);
        assertThat(get().path("availability").asText()).isEqualTo("unsupported");
    }

    private JsonNode get() {
        return service.get("tenant", "actor", "session");
    }

    // 【補足】以下はテストデータ組み立て用ヘルパー。
    // latest(): 渡した記録を「最新の構成記録」として diagnosticConfigRef() が返すようにする。
    private void latest(ObjectNode config) throws Exception {
        when(records.diagnosticConfigRef("tenant", "session")).thenReturn(Optional.of(resource("managed-config_install", config)));
    }

    // 【補足】selection(): MCP サーバー 1 件だけを選択した hosted-mcp-settings を最新の構成記録にする。
    private void selection(ObjectNode pin) throws Exception {
        ObjectNode settings = JSON.createObjectNode().put("kind", "hosted-mcp-settings");
        settings.putArray("servers").add(pin);
        latest(settings);
    }

    // 【補足】history(): MCP 設定記録の履歴（新しい順）を差し替える。ObjectNode... は Java の可変長引数。
    private void history(ObjectNode... recordsToSave) throws Exception {
        List<JsonNode> refs = new ArrayList<>();
        for (ObjectNode record : recordsToSave) {
            refs.add(resource("managed-mcp_configuration", record));
        }
        when(records.diagnosticMcpRecordRefs("tenant", "session", 257)).thenReturn(refs);
    }

    // 【補足】resource(): 値を JSON バイト列にして SHA-256 ダイジェストを計算し、resources に本体を登録したうえで、
    // 本番の記録が持つのと同じ形の参照（resourceId・kind・byteLength・digest）を返す。
    // サービスは参照の byteLength で読み出し量を見積もり、digest で本体の正しさを確かめる。
    private ObjectNode resource(String kind, JsonNode value) throws Exception {
        byte[] bytes = JSON.writeValueAsBytes(value);
        String digest = DigestUtils.sha256Hex(bytes);
        String id = kind + "-" + digest;
        resources.put(id, new StoredResource(id, kind, 1, bytes.length, digest, bytes));
        return JSON.createObjectNode().put("resourceId", id).put("kind", kind).put("schemaVersion", 1)
                .put("byteLength", bytes.length).put("digest", digest);
    }

    // 【補足】contributions(): 拡張機能の提供物（skills/commands/mcpServers）を、パーツ 1 個 + マニフェストという
    // 本番と同じ 2 段構成で登録し、マニフェストへの参照を返す。readExtensionContributions() は元の値を返すようにする。
    private ObjectNode contributions(ObjectNode value) throws Exception {
        ObjectNode part = resource("managed-extension-contributions-part", value);
        ObjectNode manifest = JSON.createObjectNode().put("kind", "managed-extension-contributions").put("formatVersion", 1)
                .put("byteLength", part.path("byteLength").asInt()).put("digest", part.path("digest").asText());
        manifest.putArray("parts").add(part);
        ObjectNode ref = resource("managed-extension-contributions", manifest);
        when(records.readExtensionContributions("tenant", "session", ref)).thenReturn(value);
        return ref;
    }

    // 【補足】pin(): MCP サーバーを ID・リビジョン・定義ダイジェストで固定（pin）する参照。
    // bundle(): 空の拡張機能構成バンドル。addSelections(): 先頭だけ enabled、残りの有効分は disabled、
    // それ以降は removed（墓標）の独立 MCP 選択を指定件数ずつ追加する。
    private static ObjectNode pin(String id) {
        return JSON.createObjectNode().put("serverId", id).put("serverRevision", 1).put("definitionDigest", DIGEST);
    }

    private static ObjectNode bundle(int revision) {
        ObjectNode bundle = JSON.createObjectNode().put("kind", "managed-extension-config-bundle").put("formatVersion", 1).put("configRevision", revision);
        bundle.putArray("packages");
        bundle.putArray("mcpServers");
        bundle.putArray("independentMcpSelections");
        return bundle;
    }

    private static void addSelections(ObjectNode bundle, int live, int removed) {
        for (int index = 0; index < live + removed; index++) {
            bundle.withArray("independentMcpSelections").add(pin((index < live ? "live-" : "removed-") + index)
                    .put("state", index == 0 ? "enabled" : index < live ? "disabled" : "removed"));
        }
    }

    // 【補足】config(): 拡張機能構成の操作記録（hosted-extension-config）を作る。
    //   previous: 1 つ前の記録への参照（連鎖をたどるため）、bundle: この操作で有効になったバンドル、
    //   baseline: 操作前のバンドル（previousBundleRef）。phase が active なら段階実行・有効化の確認応答（ack）を
    //   2 件ずつ付け、failed なら error を付ける。サービスの記録検証を通る最小限の完全な形にしてある。
    private ObjectNode config(int recordRevision, int configRevision, String phase, JsonNode previous, JsonNode bundle, JsonNode baseline) throws Exception {
        String operation = "12345678-1234-4234-8234-" + String.format("%012d", configRevision);
        ObjectNode value = JSON.createObjectNode().put("kind", "hosted-extension-config").put("formatVersion", 1)
                .put("mode", "apply").put("phaseOperationId", operation).put("configRevision", configRevision)
                .put("previousConfigRevision", configRevision - 1).put("phase", phase).put("operationId", operation).put("revision", recordRevision);
        value.set("previousRecordRef", previous == null ? JSON.nullNode() : previous);
        value.set("previousBundleRef", baseline == null ? JSON.nullNode() : baseline);
        value.putNull("restoresBundleRef");
        value.set("bundleRef", bundle == null ? JSON.nullNode() : bundle);
        value.set("rootSnapshotRef", resource("managed-extension-root", JSON.createObjectNode()));
        ObjectNode command = value.putObject("command").put("operationId", operation).put("actorKey", "a".repeat(64)).put("expectedRevision", configRevision - 1);
        command.putArray("extensions");
        ArrayNode stage = value.putArray("stageAckRefs");
        ArrayNode enable = value.putArray("enableAckRefs");
        if ("active".equals(phase)) {
            for (int id = 1; id <= 2; id++) {
                stage.add(resource("managed-extension-stage-ack", JSON.createObjectNode().put("id", id)));
                enable.add(resource("managed-extension-enable-ack", JSON.createObjectNode().put("id", id)));
            }
        }
        if ("failed".equals(phase)) {
            value.putObject("error").put("code", "failed");
        } else {
            value.putNull("error");
        }
        return value;
    }

    // 【補足】catalog(): MCP カタログ本体。出力に出てはいけない inputSchema の中身と headers に "PRIVATE" を入れてある。
    private static ObjectNode catalog(int revision) {
        ObjectNode value = JSON.createObjectNode().put("serverId", "server").put("serverRevision", 1)
                .put("definitionDigest", DIGEST).put("configRevision", revision).put("connectionGeneration", 1).put("catalogRevision", 1);
        value.putArray("tools").addObject().put("name", "search").put("description", "Search").putObject("inputSchema").put("private", "PRIVATE");
        value.putArray("resources").addObject().put("name", "note").put("uri", "note:1").put("mimeType", "text/plain");
        value.putArray("prompts");
        value.putObject("discovery").put("tools", "complete").put("resources", "failed").put("prompts", "partial");
        value.putObject("headers").put("Authorization", "PRIVATE");
        return value;
    }

    // 【補足】configuration(): MCP 設定記録。catalog を渡すと「接続が確立しカタログ公開済み（settled）」、
    // null なら「受理されただけ（admitted / intent）」の状態になる。
    private static ObjectNode configuration(int revision, JsonNode catalog) throws Exception {
        ObjectNode value = (ObjectNode) JSON.readTree("""
                {"configurationId":"configure-1","runtimeSessionId":"mcp:session","serverId":"server","serverRevision":1,
                 "configRevision":1,"catalogRevision":null,"connectionGeneration":null,"catalogRef":null,"releaseState":"active",
                 "run":{"state":"admitted","reason":null,"definition":{"definitionId":"server","definitionRevision":1,"definitionDigest":"DIGEST"},
                        "executionCallId":null,"effectId":"configure-1","dispatchId":null,"deliveryId":null,"execution":"intent","runtime":null,"delivery":null}}
                """.replace("DIGEST", DIGEST));
        value.put("configurationId", "configure-" + revision).put("configRevision", revision);
        value.withObject("/run").put("effectId", "configure-" + revision);
        if (catalog != null) {
            value.set("catalogRef", catalog);
            value.put("catalogRevision", 1).put("connectionGeneration", 1);
            value.withObject("/run").put("state", "settled").put("execution", "settled")
                    .putObject("runtime").put("runtimeBindingId", "runtime").put("generation", "1");
        }
        return value;
    }
}
