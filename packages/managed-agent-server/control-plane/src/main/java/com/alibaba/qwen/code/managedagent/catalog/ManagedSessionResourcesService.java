package com.alibaba.qwen.code.managedagent.catalog;

import com.alibaba.qwen.code.managedagent.contracts.catalog.AgentDefinitionExtensions;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedConfigInstall;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionRecords;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionRecords.InvalidRecordException;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedMcpRecords;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellSkill;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.ManagedAgentDefinitionStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionSkills;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;

// 【補足】このファイルの役割: セッションが現在使っている「リソース」（スキル・コマンド・MCP サーバーと
// その tools/resources/prompts）を、保存済みの記録から組み立てて診断用（diagnostics）JSON として返すサービス。
// 呼び出し元:
//   - server/.../api/ManagedDiagnosticsController（GET /v1/agents/sessions/{sessionId}/resources など）→ get()
//   - catalog/ManagedSkillCatalogService.get() → installedSkills()（インストール済みスキル一覧の取得）
// 設計上の特徴:
//   - 読み出し量（MAX_READ_BYTES = 8MiB）と出力量（MAX_OUTPUT_BYTES = 1MiB）に上限を設け、超えたら
//     エラーにせず「部分的（partial）」と印を付けて返す（coverage と coverageReasons で欠けた理由を示す）
//   - 記録が壊れていても（InvalidRecordException）全体を失敗させず、該当部分だけ partial にする
//   - 1 回の問い合わせの状態は内部クラス Query に閉じ込め、メソッド間で受け渡している
@Service
public class ManagedSessionResourcesService {
    // 【補足】各上限値:
    //   MAX_CONFIG_RECORDS: 設定インストール履歴をさかのぼる最大件数
    //   MAX_MCP_RECORDS: 読む MCP 設定記録の最大件数
    //   MAX_READ_BYTES / MAX_OUTPUT_BYTES: 読み出し合計・出力 JSON サイズの上限
    //   MAX_REVISION: JS の安全な整数上限（2^53-1）。リビジョン番号の検証に使う
    private static final int MAX_CONFIG_RECORDS = 64;
    private static final int MAX_MCP_RECORDS = 256;
    private static final int MAX_READ_BYTES = 8 * 1024 * 1024;
    private static final int MAX_OUTPUT_BYTES = 1024 * 1024;
    private static final long MAX_REVISION = 9_007_199_254_740_991L;
    private static final List<String> CAPABILITIES = List.of("tools", "resources", "prompts");
    private final ManagedAgentService sessions;
    private final ManagedSessionSkills skills;
    private final ManagedAgentDefinitionStore definitions;
    private final ManagedExtensionRecordStore records;
    private final ObjectMapper json;

    public ManagedSessionResourcesService(ManagedAgentService sessions, ManagedSessionSkills skills,
            ManagedAgentDefinitionStore definitions, ManagedExtensionRecordStore records,
            @Qualifier("managedAgentObjectMapper") ObjectMapper json) {
        this.sessions = sessions;
        this.skills = skills;
        this.definitions = definitions;
        this.records = records;
        this.json = json;
    }

    // 【補足】診断用リソース一覧を返す。複数の記録を読み合わせるので、REPEATABLE_READ の読み取り専用
    // トランザクションで一貫したスナップショットを読む。
    @Transactional(transactionManager = "managedAgentTransactionManager", readOnly = true, isolation = Isolation.REPEATABLE_READ)
    public JsonNode get(String tenant, String actor, String sessionId) {
        SessionRecord session = sessions.requireReadableSession(tenant, actor, sessionId);
        return new Query(tenant, sessionId).get(session);
    }

    // 【補足】インストール済み（拡張パッケージ由来を含む）スキルのうち、ユーザーが呼べるものを返す。
    // パッケージ private（修飾子なし）なので同じ catalog パッケージの ManagedSkillCatalogService から使う。
    //   - 設定を完全に読めなかったら 409（不完全な一覧を出さない）
    //   - 有効な設定リビジョンが 0（まだ設定バンドルが無い）なら Optional.empty()。
    //     呼び出し側はこの場合、セッション作成時の初期選択からスキル一覧を組み立てる
    Optional<List<WebShellSkill>> installedSkills(SessionRecord session) {
        var query = new Query(session.tenantId(), session.sessionId());
        query.attempt("configCoverage", () -> query.configuration(true));
        if (!"complete".equals(query.result.path("configCoverage").asText())) {
            throw new ManagedAgentException(409, "session_skills_unavailable", "The installed Skill catalog could not be read.");
        }
        if (query.result.path("activeConfigRevision").asLong(0) == 0) {
            return Optional.empty();
        }
        var visible = new ArrayList<WebShellSkill>();
        for (JsonNode skill : query.skillItems) {
            // Bundle commands share the skill item list but are not Skills;
            // admitting them here would show them as Skills and count them
            // against the Session Skill catalog limit.
            // バンドルコマンドはスキルと項目一覧を共有するが、スキルそのものではない。
            // ここで許可するとスキルとして表示され、Session のスキルカタログの上限にも計上される。
            if ("skill".equals(skill.path("kind").asText()) && skill.path("userInvocable").asBoolean()) {
                visible.add(new WebShellSkill(skill.get("name").textValue(), skill.get("description").textValue()));
            }
        }
        return Optional.of(visible);
    }

    // 【補足】1 回の問い合わせ専用の作業オブジェクト。結果 JSON（result）を少しずつ組み立てる。
    // 非 static の内部クラス（inner class）なので外側のフィールド（json, records など）を直接使える。
    //   selected:   セッションで選択されている MCP サーバー（serverId → ピン情報）
    //   basePins:   エージェント定義（agent definition）由来の MCP サーバー
    //   extensions: MCP サーバー ID → それを提供した拡張パッケージ ID
    //   remaining:  まだ読んでよい残りバイト数（charge() で減らす）
    // result の初期値はすべて "complete"/"available" で、問題があれば partial() で格下げしていく。
    private final class Query {
        private final String tenant;
        private final String sessionId;
        private final ObjectNode result;
        private final ArrayNode reasons;
        private final ArrayNode skillItems;
        private final ArrayNode serverItems;
        private final Map<String, JsonNode> selected = new LinkedHashMap<>();
        private final Map<String, JsonNode> basePins = new LinkedHashMap<>();
        private final Map<String, String> extensions = new LinkedHashMap<>();
        private long remaining = MAX_READ_BYTES;

        Query(String tenant, String sessionId) {
            this.tenant = tenant;
            this.sessionId = sessionId;
            result = json.createObjectNode().put("schemaVersion", 1).put("sessionId", sessionId)
                    .put("availability", "available").put("configCoverage", "complete").put("historyCoverage", "complete")
                    .putNull("activeConfigRevision").putNull("activeOperationPhase").put("outputTruncated", false);
            reasons = result.putArray("coverageReasons");
            skillItems = result.putArray("skills");
            serverItems = result.putArray("servers");
        }

        // 【補足】リソース一覧を組み立てる手順:
        //   1. 診断用の読み取りリビジョンを記録。ワークスペース無し・READ プロファイルなら "unsupported" で終了
        //   2. 設定（configCoverage）: 有効スキル一覧、エージェント定義由来の MCP ピン（basePins）、
        //      設定インストール履歴（configuration()）を読み、selected を確定する
        //   3. 履歴（historyCoverage）: MCP 設定記録を最大 MAX_MCP_RECORDS 件読み、選択中サーバーごとに
        //      - attempts: 最新の設定試行（configRevision が最大）
        //      - published: カタログ公開済みの記録。現在のピンと一致するものを優先し、同条件なら新しい方
        //   4. 選択中サーバーごとに出力項目を作る。origin は "extension"（拡張由来）/"base"（定義由来）/
        //      "independent"（ユーザーが個別に追加）。公開カタログがあれば catalog() で機能一覧を埋める
        //   5. boundOutput() で出力サイズを上限内に収める
        //   6. 履歴が部分的にしか読めなかった場合は、最新状態が不明なので全サーバーを historical=true にし、
        //      発見状態も "stale" に落とす
        JsonNode get(SessionRecord session) {
            result.put("readRevision", records.diagnosticReadRevision(tenant, sessionId));
            if (session.workspace() == null || WorkspaceToolProfiles.READ.equals(session.toolProfile())) {
                return result.put("availability", "unsupported");
            }
            attempt("configCoverage", () -> {
                JsonNode catalog = json.valueToTree(skills.effective(session));
                charge(bytes(catalog));
                appendSkills(catalog, "skill", null);
                if (session.agentDefinitionDigest() != null) {
                    Map<String, Object> definition = definitions.pinnedContent(session);
                    charge(bytes(json.valueToTree(definition)));
                    for (Map<String, Object> pin : AgentDefinitionExtensions.mcpServers(definition.get("mcp_servers"), session.toolProfile())) {
                        JsonNode node = json.valueToTree(pin);
                        basePins.put(node.path("serverId").asText(), node);
                    }
                }
                configuration(false);
            });
            Map<String, JsonNode> attempts = new LinkedHashMap<>();
            Map<String, JsonNode> published = new LinkedHashMap<>();
            List<JsonNode> refs = records.diagnosticMcpRecordRefs(tenant, sessionId, MAX_MCP_RECORDS + 1);
            if (refs.size() > MAX_MCP_RECORDS) {
                partial("historyCoverage", "mcp_history_limit");
            }
            for (JsonNode ref : refs.subList(0, Math.min(refs.size(), MAX_MCP_RECORDS))) {
                if (remaining == 0) {
                    partial("historyCoverage", "resource_read_limit");
                    break;
                }
                attempt("historyCoverage", () -> {
                    JsonNode record = read(ref, "managed-mcp_configuration");
                    ManagedMcpRecords.requireConfiguration(record);
                    ManagedExtensionRecords.count(record.get("configRevision"), 1, MAX_REVISION, "MCP attempt revision");
                    ManagedExtensionRecords.count(record.get("serverRevision"), 1, MAX_REVISION, "MCP server revision");
                    if (record.hasNonNull("catalogRevision")) {
                        ManagedExtensionRecords.count(record.get("catalogRevision"), 1, MAX_REVISION, "MCP catalog revision");
                    }
                    String server = record.path("serverId").asText();
                    if (selected.containsKey(server)) {
                        attempts.merge(server, record, ManagedSessionResourcesService::newer);
                        if (record.hasNonNull("catalogRef")) {
                            published.merge(server, record, (previous, next) -> {
                                boolean before = samePin(selected.get(server), previous);
                                return before != samePin(selected.get(server), next) ? before ? previous : next : newer(previous, next);
                            });
                        }
                    }
                });
            }
            for (var entry : selected.entrySet()) {
                JsonNode pin = entry.getValue();
                String extension = extensions.get(entry.getKey());
                ObjectNode server = serverItems.addObject().put("serverId", entry.getKey())
                        .put("serverRevision", pin.path("serverRevision").asLong()).put("extensionId", extension)
                        .put("origin", extension != null ? "extension" : pinMatches(basePins.get(entry.getKey()), pin) ? "base" : "independent")
                        .put("selectionState", pin.path("state").asText("enabled")).put("liveState", "unknown")
                        .putNull("catalogRevision").putNull("catalogServerRevision").putNull("attemptRevision").putNull("attemptServerRevision")
                        .putNull("lastAttemptState").putNull("lastExecutionState").putNull("releaseState").put("historical", false);
                ObjectNode discovery = server.putObject("discovery");
                for (String kind : CAPABILITIES) {
                    server.putArray(kind);
                    discovery.put(kind, "unknown");
                }
                JsonNode latest = attempts.get(entry.getKey());
                if (latest != null) {
                    server.set("attemptRevision", latest.get("configRevision"));
                    server.set("attemptServerRevision", latest.get("serverRevision"));
                    server.set("lastAttemptState", latest.path("run").get("state"));
                    server.set("lastExecutionState", latest.path("run").get("execution"));
                    server.set("releaseState", latest.get("releaseState"));
                }
                JsonNode catalog = published.get(entry.getKey());
                if (catalog != null) {
                    attempt("historyCoverage", () -> catalog(server, pin, latest, catalog));
                }
            }
            boundOutput();
            if ("partial".equals(result.path("historyCoverage").asText())) {
                for (JsonNode server : serverItems) {
                    ((ObjectNode) server).put("historical", true).putNull("attemptRevision").putNull("attemptServerRevision")
                            .putNull("lastAttemptState").putNull("lastExecutionState").putNull("releaseState");
                    for (String kind : CAPABILITIES) {
                        if (!"unknown".equals(server.path("discovery").path(kind).asText())) {
                            ((ObjectNode) server.get("discovery")).put(kind, "stale");
                        }
                    }
                }
            }
            return result;
        }

        // 【補足】最新の設定インストール記録（config install）から、有効な設定バンドルを探して読む。
        //   - 記録が無ければ、エージェント定義由来のピンだけを選択とする
        //   - パッケージ形式でない旧形式（hosted-mcp-settings）なら、そのサーバー一覧をそのまま選択とする
        //   - パッケージ形式なら、phase が "active" の記録が見つかるまで previousRecordRef をたどって履歴をさかのぼる
        //     （インストール処理中の記録は未確定なので、1 つ前の確定済みバンドルを使う）。
        //     循環参照（seen で検出）は不正記録、MAX_CONFIG_RECORDS 件を超えたら partial
        // skillsOnly=true のときはスキルだけ読み、MCP 選択は組み立てない（installedSkills() 用）。
        private void configuration(boolean skillsOnly) {
            var latest = records.diagnosticConfigRef(tenant, sessionId);
            if (latest.isEmpty()) {
                selected.putAll(basePins);
                return;
            }
            JsonNode current = read(latest.get(), "managed-config_install");
            if (!ManagedConfigInstall.isPackageConfig(current)) {
                require("hosted-mcp-settings".equals(current.path("kind").asText()), "Invalid MCP settings");
                if (!skillsOnly) {
                    select(current.path("servers"));
                }
                return;
            }
            Set<String> seen = new HashSet<>();
            seen.add(latest.get().path("resourceId").asText());
            for (int count = 1; ; count++) {
                ManagedConfigInstall.require(current);
                if (count == 1) {
                    result.set("activeOperationPhase", current.get("phase"));
                }
                if ("active".equals(current.path("phase").asText())) {
                    bundle(current.get("bundleRef"), skillsOnly);
                    return;
                }
                JsonNode previous = current.get("previousRecordRef");
                if (previous.isNull()) {
                    bundle(current.get("previousBundleRef"), skillsOnly);
                    return;
                }
                if (count == MAX_CONFIG_RECORDS) {
                    partial("configCoverage", "configuration_history_limit");
                    return;
                }
                require(seen.add(previous.path("resourceId").asText()), "Configuration history cycle");
                JsonNode predecessor = read(previous, "managed-config_install");
                if (!ManagedConfigInstall.isPackageConfig(predecessor)) {
                    bundle(current.get("previousBundleRef"), skillsOnly);
                    return;
                }
                current = predecessor;
            }
        }

        // 【補足】設定バンドル（managed-extension-config-bundle）を読み、
        //   1. activeConfigRevision を記録し、個別選択の MCP サーバー（independentMcpSelections）を選択に入れる
        //   2. 最大 32 個のパッケージそれぞれについて、貢献物（contributions: パッケージが提供するスキル・コマンド・
        //      MCP サーバー）のマニフェストを読み、分割パーツの長さ合計が一致するか検証してから本体を読む
        //   3. スキル・コマンドを skillItems に追加し、MCP サーバー名を "拡張ID:サーバー名" で extensions に記録
        //   4. バンドルの有効 MCP サーバー一覧のうち、まだ選択に無く拡張由来と確認できるものを選択に追加。
        //      どの拡張由来か分からないものは partial（extension_attribution_unavailable）
        private void bundle(JsonNode ref, boolean skillsOnly) {
            if (ref == null || ref.isNull()) {
                selected.putAll(basePins);
                return;
            }
            JsonNode bundle = read(ref, "managed-extension-config-bundle");
            require("managed-extension-config-bundle".equals(bundle.path("kind").asText())
                    && bundle.path("formatVersion").asInt() == 1, "Invalid configuration bundle");
            result.put("activeConfigRevision", ManagedExtensionRecords.count(bundle.get("configRevision"), 0, MAX_REVISION, "Configuration revision"));
            if (!skillsOnly) {
                select(bundle.path("independentMcpSelections"));
            }
            require(bundle.path("packages").isArray() && bundle.path("packages").size() <= 32, "Invalid package list");
            for (JsonNode pkg : bundle.path("packages")) {
                attempt("configCoverage", () -> {
                    String extension = pkg.path("pin").path("extensionId").asText();
                    require(extension.matches("[A-Za-z0-9._:-]{1,128}"), "Invalid package identity");
                    JsonNode contributionRef = pkg.path("contributionsRef");
                    JsonNode manifest = read(contributionRef, "managed-extension-contributions");
                    long length = ManagedExtensionRecords.count(manifest.get("byteLength"), 1, 2 * 1024 * 1024, "Contribution length");
                    require(manifest.path("parts").isArray() && !manifest.path("parts").isEmpty()
                            && manifest.path("parts").size() <= 32, "Invalid contribution parts");
                    long partBytes = 0;
                    for (JsonNode part : manifest.path("parts")) {
                        ManagedExtensionRecords.durableRef(part, "Contribution part");
                        require("managed-extension-contributions-part".equals(part.path("kind").asText()), "Invalid contribution part kind");
                        partBytes += part.path("byteLength").asLong();
                    }
                    require(partBytes == length, "Contribution parts length conflicts");
                    charge(length + contributionRef.path("byteLength").asLong());
                    JsonNode contributions = records.readExtensionContributions(tenant, sessionId, contributionRef);
                    appendSkills(contributions.path("skills"), "skill", extension);
                    appendSkills(contributions.path("commands"), "command", extension);
                    if (skillsOnly) {
                        return;
                    }
                    require(contributions.path("mcpServers").isObject(), "Invalid package MCP servers");
                    contributions.path("mcpServers").fieldNames().forEachRemaining(name -> extensions.put(extension + ":" + name, extension));
                });
            }
            if (skillsOnly) {
                return;
            }
            JsonNode effective = bundle.path("mcpServers");
            require(effective.isArray() && effective.size() <= 32, "Invalid effective MCP list");
            for (JsonNode pin : effective) {
                pin(pin);
                String id = pin.path("serverId").asText();
                if (!selected.containsKey(id)) {
                    if (extensions.containsKey(id)) {
                        selected.put(id, pin);
                    } else {
                        partial("configCoverage", "extension_attribution_unavailable");
                    }
                }
            }
        }

        // 【補足】MCP 選択一覧を検証して selected に入れる。removed 以外（実際に使われる）は最大 32 件。
        private void select(JsonNode pins) {
            require(pins.isArray() && pins.size() <= ManagedExtensionRecords.MAX_MCP_SELECTION_ENTRIES,
                    "Invalid MCP selections");
            int live = 0;
            for (JsonNode pin : pins) {
                pin(pin);
                require(Set.of("enabled", "disabled", "removed").contains(pin.path("state").asText()), "Invalid MCP selection state");
                if (!"removed".equals(pin.path("state").asText())) {
                    live++;
                }
            }
            require(live <= 32, "Invalid MCP selections");
            for (JsonNode pin : pins) {
                selected.put(pin.path("serverId").asText(), pin);
            }
        }

        // 【補足】スキル/コマンドを出力用の形式で skillItems に追加する。
        // modelInvocable（モデルが自動で呼べるか）と userInvocable（ユーザーが呼べるか）の既定値が種類で異なる:
        //   - command: モデルからは既定で呼べない（modelInvocable キー、既定 false）、ユーザーからは常に呼べる
        //   - skill: model_invocable / user_invocable キー（snake_case）で、どちらも既定 true
        private void appendSkills(JsonNode entries, String kind, String extension) {
            require(entries.isArray(), "Invalid skill catalog");
            for (JsonNode skill : entries) {
                require(skill.path("name").isTextual() && skill.path("description").isTextual(), "Invalid skill metadata");
                skillItems.addObject().put("name", skill.path("name").asText()).put("description", skill.path("description").asText())
                        .put("kind", kind).put("origin", extension == null ? "base" : "extension").put("extensionId", extension)
                        .put("modelInvocable", "command".equals(kind) ? skill.path("modelInvocable").asBoolean(false) : skill.path("model_invocable").asBoolean(true))
                        .put("userInvocable", "command".equals(kind) || skill.path("user_invocable").asBoolean(true));
            }
        }

        // 【補足】公開済み MCP カタログを読み、サーバー項目に tools/resources/prompts を追加する。
        //   - 記録とカタログ本体の識別情報（serverId, revision 等、定義ダイジェスト）が一致するか検証
        //   - 現在のピンと違う、最新試行ではない、無効化されている、リリース状態が active でない、のいずれかなら
        //     historical=true（過去の情報）とし、発見状態を "stale" にする
        //   - 機能ごとに name/description/uri/mimeType だけを安全にコピー（余計なフィールドを出さない）
        private void catalog(ObjectNode server, JsonNode pin, JsonNode latest, JsonNode published) {
            JsonNode catalog = read(published.get("catalogRef"), "managed-mcp-catalog");
            for (String field : List.of("serverId", "serverRevision", "configRevision", "connectionGeneration", "catalogRevision")) {
                require(published.path(field).equals(catalog.path(field)), "MCP catalog identity conflicts");
            }
            require(published.path("run").path("definition").path("definitionDigest").equals(catalog.path("definitionDigest")), "MCP catalog pin conflicts");
            boolean historical = !samePin(pin, published) || latest != published
                    || !"enabled".equals(server.path("selectionState").asText()) || !"active".equals(published.path("releaseState").asText());
            server.put("historical", historical);
            server.set("catalogRevision", published.get("catalogRevision"));
            server.set("catalogServerRevision", published.get("serverRevision"));
            for (String kind : CAPABILITIES) {
                require(catalog.path(kind).isArray(), "Invalid MCP catalog capabilities");
                ArrayNode values = (ArrayNode) server.get(kind);
                for (JsonNode capability : catalog.path(kind)) {
                    require(capability.path("name").isTextual(), "Invalid MCP catalog metadata");
                    ObjectNode safe = values.addObject().put("name", capability.path("name").asText());
                    for (String field : List.of("description", "uri", "mimeType")) {
                        if (capability.path(field).isTextual()) {
                            safe.set(field, capability.get(field));
                        }
                    }
                }
                String state = catalog.path("discovery").path(kind).asText();
                require(Set.of("complete", "partial", "failed", "stale").contains(state), "Invalid MCP discovery state");
                ((ObjectNode) server.get("discovery")).put(kind, historical ? "stale" : state);
            }
        }

        // 【補足】記録リソースを 1 件読む共通処理。参照（ref）の形式と種類を検証し、読み出し予算を消費（charge）
        // してから、コミット済みリソースを読み JSON として解析する。
        private JsonNode read(JsonNode ref, String kind) {
            ManagedExtensionRecords.durableRef(ref, "Diagnostic reference");
            require(kind.equals(ref.path("kind").asText()) && ref.path("schemaVersion").asInt() == 1, "Invalid diagnostic resource kind");
            charge(ref.path("byteLength").asLong());
            var resource = records.readCommittedResource(tenant, sessionId, ref);
            JsonNode value = ManagedExtensionRecordStore.parse(new String(resource.bytes(), StandardCharsets.UTF_8));
            require(value != null, "Invalid diagnostic resource");
            return value;
        }

        // 【補足】読み出し予算から length バイト差し引く。足りなければ残りを 0 にして ReadLimitException を投げ、
        // attempt() で partial（resource_read_limit）に変換される。
        private void charge(long length) {
            if (length < 0 || length > remaining) {
                remaining = 0;
                throw new ReadLimitException();
            }
            remaining -= length;
        }

        // 【補足】読み出し処理を実行し、想定内の失敗を「部分的な結果」に変換する共通ラッパー。
        //   - 予算超過 → resource_read_limit、不正な記録 → invalid_resource、409（リソース利用不可）→ resource_unavailable
        //   - それ以外の API 例外（404 など）はそのまま上に投げる
        private void attempt(String coverage, Runnable read) {
            try {
                read.run();
            } catch (ReadLimitException error) {
                partial(coverage, "resource_read_limit");
            } catch (InvalidRecordException error) {
                partial(coverage, "invalid_resource");
            } catch (ManagedAgentException error) {
                if (error.getStatus() != 409) {
                    throw error;
                }
                partial(coverage, "resource_unavailable");
            }
        }

        // 【補足】指定の coverage（configCoverage / historyCoverage）と全体の availability を "partial" にし、
        // 理由を重複なしで coverageReasons に追加する。
        private void partial(String coverage, String reason) {
            result.put(coverage, "partial").put("availability", "partial");
            for (JsonNode existing : reasons) {
                if (reason.equals(existing.asText())) {
                    return;
                }
            }
            reasons.add(reason);
        }

        // 【補足】出力 JSON が 1MiB を超えたら、末尾から要素を削って（余裕 4KiB を残して）収める。
        // 先にスキル、次に各 MCP サーバーの機能一覧を削り、削った箇所は partial として示す。
        private void boundOutput() {
            long size = bytes(result);
            if (size <= MAX_OUTPUT_BYTES) {
                return;
            }
            result.put("outputTruncated", true);
            while (!skillItems.isEmpty() && size > MAX_OUTPUT_BYTES - 4096) {
                size -= bytes(skillItems.remove(skillItems.size() - 1)) + 1L;
                partial("configCoverage", "public_output_limit");
            }
            for (JsonNode server : serverItems) {
                for (String kind : CAPABILITIES) {
                    ArrayNode values = (ArrayNode) server.get(kind);
                    while (!values.isEmpty() && size > MAX_OUTPUT_BYTES - 4096) {
                        size -= bytes(values.remove(values.size() - 1)) + 1L;
                        partial("historyCoverage", "public_output_limit");
                        ((ObjectNode) server.get("discovery")).put(kind, "partial");
                    }
                }
            }
        }
    }

    // 【補足】JSON をシリアライズしたときのバイト数（サイズ制限の計算用）。
    private int bytes(JsonNode node) {
        try {
            return json.writeValueAsBytes(node).length;
        } catch (JsonProcessingException error) {
            throw new IllegalStateException("Cannot encode resource diagnostics", error);
        }
    }

    // 【補足】MCP ピン（サーバー ID・定義ダイジェスト・サーバーリビジョンの組）の形式を検証する。
    private static void pin(JsonNode pin) {
        require(pin.path("serverId").asText().matches("[A-Za-z0-9._:-]{1,128}")
                && pin.path("definitionDigest").asText().matches("[a-f0-9]{64}"), "Invalid MCP pin");
        ManagedExtensionRecords.count(pin.get("serverRevision"), 1, MAX_REVISION, "MCP server revision");
    }

    // 【補足】2 つのピンが同一（ID・リビジョン・定義ダイジェストが一致）か。origin が "base" かの判定に使う。
    private static boolean pinMatches(JsonNode left, JsonNode right) {
        return left != null && left.path("serverId").equals(right.path("serverId"))
                && left.path("serverRevision").asLong() == right.path("serverRevision").asLong()
                && left.path("definitionDigest").equals(right.path("definitionDigest"));
    }

    // 【補足】ピンと MCP 設定記録（実行時に使われた定義）が同じサーバー定義を指しているか。
    private static boolean samePin(JsonNode pin, JsonNode record) {
        return pin.path("serverRevision").asLong() == record.path("serverRevision").asLong()
                && pin.path("definitionDigest").equals(record.path("run").path("definition").path("definitionDigest"));
    }

    // 【補足】configRevision が大きい（新しい）方を返す。同じなら左を優先。
    private static JsonNode newer(JsonNode left, JsonNode right) {
        return left.path("configRevision").asLong() >= right.path("configRevision").asLong() ? left : right;
    }

    // 【補足】条件を満たさなければ InvalidRecordException（不正記録）を投げる。attempt() で partial に変換される。
    private static void require(boolean value, String message) {
        if (!value) {
            throw new InvalidRecordException(message);
        }
    }

    // 【補足】読み出し予算超過を表す内部専用の例外（スタック情報は不要な制御フロー用途）。
    private static final class ReadLimitException extends RuntimeException {
        private static final long serialVersionUID = 1L;
    }
}
