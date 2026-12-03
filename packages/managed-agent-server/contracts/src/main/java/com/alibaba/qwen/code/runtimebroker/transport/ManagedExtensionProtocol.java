package com.alibaba.qwen.code.runtimebroker.transport;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionRecords;
import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.protocol.ManagedContextProtocol;

import java.util.Arrays;
import java.util.Base64;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;

/** Narrow Hosted controls; executable settings are added only by the Java preparation gateway. （ホスト型拡張機能の、範囲を絞った制御。実行可能な設定は Java 側の準備ゲートウェイだけが追加する。） */
// 【補足】このファイルの役割: Runtime 上の拡張機能（extension: 追加の MCP サーバー・Hook・Skill などをまとめたパッケージ）
// を管理サーバーから操作する制御メッセージと、その応答の検証。主な kind:
// - extension-prepare: 拡張機能セットの準備（どのパッケージのどの版を使うか＝pin の一覧と、MCP / Hook の基本設定）
// - extension-activate: 準備済みの版を有効化（revision は expectedRevision + 1 でなければならない＝楽観的ロック）
// - extension-status / extension-reconcile: 状態確認・停止して整合を取る（復旧系）
// - extension-asset-read / extension-asset-glob: 拡張機能パッケージ内のファイル読み取り・検索
// - extension-skill-*: Skill の候補一覧・スナップショット作成・アーカイブの分割取得
// 呼び出し元: runtime-broker の RuntimeBrokerService（isRecovery）、runtime-http の HttpRuntimeTransport
// （PATH への POST と response() による応答検証）。
// 方針: 「Runtime（Worker）は信頼しきらない」。Worker から返る値もサイズ・形式・要求との一致を厳密に確認する。
public final class ManagedExtensionProtocol {
    public static final String PATH = "/internal/managed-runtime/v3/extensions";
    public static final int REQUEST_LIMIT = 512 * 1024;
    public static final int RESPONSE_LIMIT = 8 * 1024 * 1024;
    private static final Set<String> KINDS = Set.of("extension-prepare", "extension-activate", "extension-status", "extension-reconcile",
            "extension-asset-read", "extension-asset-glob", "extension-skill-candidates", "extension-skill-snapshot", "extension-skill-archive");

    private ManagedExtensionProtocol() { }

    public static boolean isOperation(Map<String, Object> operation) {
        return operation.get("kind") instanceof String kind && KINDS.contains(kind);
    }

    public static boolean isRecovery(Map<String, Object> operation) {
        return "extension-status".equals(operation.get("kind")) || "extension-reconcile".equals(operation.get("kind"));
    }

    // 【補足】ツール入力に managedExtension フィールドがある場合（拡張機能由来のツール呼び出し）だけ検証する。
    // 無ければ何もせず return。ある場合は、Session が拡張機能を実行できるプロファイルであり、
    // harnessSessionId がこの Session と一致し、pin（拡張機能 ID・パッケージ版数・ダイジェスト・設定版数）が
    // 正しい形式であることを確認する。他 Session 向けに束縛された入力の流用を防ぐ。
    public static void requireBoundInput(RuntimeSession session, Object input) {
        if (!(input instanceof Map<?, ?> fields) || !fields.containsKey("managedExtension")) {
            return;
        }
        if (!ManagedExtensionExecutionProfile.admits(session.getScope().getCapabilityDigest())
                || !(fields.get("managedExtension") instanceof Map<?, ?> extension)
                || !extension.keySet().equals(Set.of("harnessSessionId", "configRevision", "pin"))
                || !session.getHarnessSessionId().equals(extension.get("harnessSessionId"))
                || !counter(extension.get("configRevision"), 1)
                || !(extension.get("pin") instanceof Map<?, ?> pin)
                || !pin.keySet().containsAll(Set.of("extensionId", "packageRevision", "packageDigest"))
                || !Set.of("extensionId", "packageRevision", "packageDigest", "settingsRevision").containsAll(pin.keySet())
                || !(pin.get("extensionId") instanceof String id) || !id.matches("ext_[a-f0-9-]{36}")
                || !counter(pin.get("packageRevision"), 1) || !digest(pin.get("packageDigest"))
                || pin.containsKey("settingsRevision") && !counter(pin.get("settingsRevision"), 1)) {
            throw invalid();
        }
    }

    // 【補足】送信前の操作の検証。共通で operationId が UUID 形式であることを確認し、kind ごとに分岐する:
    // - prepare: operation と内側の command の operationId / expectedRevision / extensions が一致すること、
    //   拡張機能は 32 個まで・ID 重複なし、MCP サーバーも 32 個まで。expectedRevision が 2^53-1 だと
    //   次の版数（+1）が JS の安全な整数を超えるので拒否する。
    // - activate / reconcile: revision == expectedRevision + 1。
    // - skill-snapshot / skill-archive: Skill パスとダイジェスト、アーカイブの読み出し位置（100 MiB 以内）。
    // - asset-read / asset-glob: パスは相対パスで、".." やバックスラッシュ、NUL を含まない（パッケージ外への脱出防止）。
    public static void validateOperation(Map<String, Object> operation) {
        if (!BrokerValues.isWellFormedJson(operation) || !isOperation(operation)
                || !(operation.get("operationId") instanceof String operationId)
                || !operationId.matches("(?i)[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}")) {
            throw invalid();
        }
        String kind = (String) operation.get("kind");
        if ("extension-prepare".equals(kind)) {
            if (!operation.keySet().equals(Set.of("kind", "operationId", "command", "expectedRevision", "extensions",
                    "baseMcpServers", "baseHookCatalog"))
                    || !(operation.get("command") instanceof Map<?, ?> command)
                    || !command.keySet().containsAll(Set.of("operationId", "actorKey", "expectedRevision", "extensions"))
                    || !Set.of("operationId", "actorKey", "expectedRevision", "extensions", "mcpChange").containsAll(command.keySet())
                    || !operationId.equals(command.get("operationId"))
                    || !(command.get("actorKey") instanceof String actor) || !actor.matches("[a-f0-9]{64}")
                    || !counter(operation.get("expectedRevision"), 0)
                    || BrokerValues.exactLong(operation.get("expectedRevision")) == 9_007_199_254_740_991L
                    || !Objects.equals(operation.get("expectedRevision"), command.get("expectedRevision"))
                    || !Objects.equals(operation.get("extensions"), command.get("extensions"))
                    || !(operation.get("extensions") instanceof List<?> pins) || pins.size() > 32
                    || !(operation.get("baseMcpServers") instanceof List<?> servers) || servers.size() > 32
                    || operation.get("baseHookCatalog") != null && !(operation.get("baseHookCatalog") instanceof Map)) {
                throw invalid();
            }
            Set<String> identities = new HashSet<>();
            for (Object item : pins) {
                if (!(item instanceof Map<?, ?> pin)
                        || !Set.of("extensionId", "packageRevision", "packageDigest", "settingsRevision").containsAll(pin.keySet())
                        || !(pin.get("extensionId") instanceof String id) || !id.matches("ext_[a-f0-9-]{36}")
                        || !identities.add(id) || !counter(pin.get("packageRevision"), 1)
                        || !(pin.get("packageDigest") instanceof String digest) || !digest.matches("[a-f0-9]{64}")
                        || pin.containsKey("settingsRevision") && !counter(pin.get("settingsRevision"), 1)) {
                    throw invalid();
                }
            }
            mcpPins(servers, false);
            if (operation.get("baseHookCatalog") instanceof Map<?, ?> hook
                    && (!hook.keySet().equals(Set.of("catalogId", "catalogRevision", "definitionDigest"))
                    || !identity(hook.get("catalogId")) || !counter(hook.get("catalogRevision"), 1)
                    || !digest(hook.get("definitionDigest")))) {
                throw invalid();
            }
            if (command.containsKey("mcpChange")) {
                mcpChange(command.get("mcpChange"));
            }
        } else if ("extension-activate".equals(kind) || "extension-reconcile".equals(kind)) {
            if (!operation.keySet().equals(Set.of("kind", "operationId", "expectedRevision", "revision"))
                    || !counter(operation.get("expectedRevision"), 0) || !counter(operation.get("revision"), 1)
                    || ((Number) operation.get("revision")).longValue() != ((Number) operation.get("expectedRevision")).longValue() + 1) {
                throw invalid();
            }
        } else if ("extension-skill-snapshot".equals(kind)) {
            if (!operation.keySet().equals(Set.of("kind", "operationId", "path", "digest"))
                    || !skillPath(operation.get("path")) || !digest(operation.get("digest"))) {
                throw invalid();
            }
        } else if ("extension-skill-archive".equals(kind)) {
            if (!operation.keySet().equals(Set.of("kind", "operationId", "preparationId", "offset"))
                    || !uuid(operation.get("preparationId")) || !counter(operation.get("offset"), 0)
                    || BrokerValues.exactLong(operation.get("offset")) > 100L * 1024 * 1024) {
                throw invalid();
            }
        } else if ("extension-status".equals(kind) || "extension-skill-candidates".equals(kind)) {
            if (!operation.keySet().equals(Set.of("kind", "operationId"))) {
                throw invalid();
            }
        } else {
            String field = "extension-asset-read".equals(kind) ? "path" : "pattern";
            if (!operation.keySet().equals(Set.of("kind", "operationId", "revision", "extensionId", field))
                    || !counter(operation.get("revision"), 1)
                    || !(operation.get("extensionId") instanceof String id) || !id.matches("ext_[a-f0-9-]{36}")
                    || !(operation.get(field) instanceof String path) || path.isEmpty() || path.length() > 4096
                    || path.indexOf('\0') >= 0 || path.startsWith("/") || path.contains("\\")
                    || Arrays.stream(path.split("/", -1)).anyMatch(segment -> segment.equals(".."))) {
                throw invalid();
            }
        }
    }

    // 【補足】Runtime 応答の検証。手順:
    // 1. エンベロープ（protocolVersion=1、sessionKey がこの Session、result.operationId が要求と一致）を確認。
    // 2. skill 系は validateSkillResponse()、asset 系は追加検証なし、それ以外（prepare/activate/status/reconcile）は
    //    state・revision・executionMode（Session の能力プロファイルと一致）を確認。
    // 3. reconcile で stopped の場合は、各実行主体（owner）が停止したことの receipt（受領証明）一覧を検証する。
    //    owner の重複なし、sessionId と mode の一致、linux-cgroup なら process_tree・それ以外は process_group 単位で停止、
    //    さらに「登録済み owner を網羅した」ことを示す coverage 付きの receipt がちょうど 1 件あることを要求する。
    //    これにより「一部のプロセスだけ止めて完了と報告する」応答を受け入れないようにしている。
    public static Map<String, Object> response(byte[] bytes, RuntimeScope scope, String harnessSessionId, Map<String, Object> request) {
        Map<String, Object> envelope = ManagedContextProtocol.parse(bytes);
        Map<String, Object> sessionKey = Map.of("tenantId", scope.getTenantId(), "workspaceId", scope.getWorkspaceId(),
                "sessionId", harnessSessionId);
        if (!envelope.keySet().equals(Set.of("protocolVersion", "sessionKey", "result"))
                || !Integer.valueOf(1).equals(envelope.get("protocolVersion"))
                || !sessionKey.equals(envelope.get("sessionKey"))
                || !(envelope.get("result") instanceof Map<?, ?> result)
                || !request.get("operationId").equals(result.get("operationId"))) {
            throw invalidResponse();
        }
        if (String.valueOf(request.get("kind")).startsWith("extension-skill-")) {
            validateSkillResponse(request, result);
        } else if (!String.valueOf(request.get("kind")).startsWith("extension-asset-")) {
            if (!(result.get("state") instanceof String state)
                    || !("extension-reconcile".equals(request.get("kind"))
                            ? Set.of("stopped", "outcome_unknown") : Set.of("prepared", "active", "failed", "outcome_unknown")).contains(state)
                    || !counter(result.get("revision"), 0)
                    || !(result.get("executionMode") instanceof String mode)
                    || !ManagedExtensionExecutionProfile.mode(scope.getCapabilityDigest()).equals(mode)) {
                throw invalidResponse();
            }
            if (("extension-activate".equals(request.get("kind")) || "extension-reconcile".equals(request.get("kind")))
                    && !Objects.equals(BrokerValues.exactLong(request.get("revision")), BrokerValues.exactLong(result.get("revision")))) {
                throw invalidResponse();
            }
            if ("extension-reconcile".equals(request.get("kind")) && "stopped".equals(result.get("state"))) {
                if (!(result.get("receipts") instanceof List<?> receipts) || receipts.isEmpty() || receipts.size() > 100_000) {
                    throw invalidResponse();
                }
                Set<String> owners = new HashSet<>();
                boolean coverage = false;
                for (Object receipt : receipts) {
                    if (!(receipt instanceof Map<?, ?> proof)
                            || !proof.keySet().containsAll(Set.of("ownerId", "sessionId", "configRevision", "mode", "scope", "state"))
                            || !Set.of("ownerId", "sessionId", "configRevision", "mode", "scope", "state", "coverage", "journalId").containsAll(proof.keySet())
                            || !(proof.get("ownerId") instanceof String id) || id.isBlank() || !owners.add(id)
                            || !harnessSessionId.equals(proof.get("sessionId")) || !counter(proof.get("configRevision"), 1)
                            || BrokerValues.exactLong(proof.get("configRevision")) > BrokerValues.exactLong(result.get("revision"))
                            || !result.get("executionMode").equals(proof.get("mode"))
                            || !("linux-cgroup".equals(proof.get("mode")) ? "process_tree" : "process_group").equals(proof.get("scope"))
                            || !"stopped".equals(proof.get("state"))) {
                        throw invalidResponse();
                    }
                    if (proof.containsKey("coverage") || proof.containsKey("journalId")) {
                        if (coverage || !"registered-owners".equals(proof.get("coverage"))
                                || !(proof.get("journalId") instanceof String journalId) || journalId.isBlank()) {
                            throw invalidResponse();
                        }
                        coverage = true;
                    }
                }
                if (!coverage) {
                    throw invalidResponse();
                }
            }
        }
        @SuppressWarnings("unchecked")
        Map<String, Object> value = (Map<String, Object>) result;
        return BrokerValues.immutableMap(value);
    }

    // 【補足】Skill 系応答の検証:
    // - candidates: 最大 256 件。各候補の名前・説明・パス（重複不可）・ダイジェスト・shadowed（同名 Skill に隠されているか）・
    //   compatible（互換性があるか）を確認。
    // - snapshot: 準備 ID（UUID）、元データのダイジェスト、サイズ（1 バイト〜100 MiB）。
    // - archive（それ以外）: アーカイブを分割して取得する 1 チャンク。base64 文字列は 349528 文字以下
    //   （= 256 KiB を base64 化した長さ）で、デコード後 1〜256 KiB、offset + 長さ が totalBytes を超えないこと。
    private static void validateSkillResponse(Map<String, Object> request, Map<?, ?> result) {
        String kind = (String) request.get("kind");
        if ("extension-skill-candidates".equals(kind)) {
            if (!result.keySet().equals(Set.of("operationId", "candidates"))
                    || !(result.get("candidates") instanceof List<?> candidates) || candidates.size() > 256) {
                throw invalidResponse();
            }
            Set<Object> paths = new HashSet<>();
            for (Object item : candidates) {
                if (!(item instanceof Map<?, ?> candidate)
                        || !candidate.keySet().containsAll(Set.of("name", "description", "path", "digest", "shadowed", "compatible"))
                        || !Set.of("name", "description", "path", "digest", "shadowed", "compatible", "error").containsAll(candidate.keySet())
                        || !boundedText(candidate.get("name"), 256)
                        || !(candidate.get("description") instanceof String description) || description.length() > 4096 || description.indexOf('\0') >= 0
                        || !skillPath(candidate.get("path")) || !paths.add(candidate.get("path"))
                        || !digest(candidate.get("digest")) || !(candidate.get("shadowed") instanceof Boolean)
                        || !(candidate.get("compatible") instanceof Boolean)
                        || candidate.containsKey("error") && !boundedText(candidate.get("error"), 4096)) {
                    throw invalidResponse();
                }
            }
        } else if ("extension-skill-snapshot".equals(kind)) {
            if (!result.keySet().equals(Set.of("operationId", "preparationId", "sourceDigest", "byteLength"))
                    || !uuid(result.get("preparationId")) || !digest(result.get("sourceDigest"))
                    || !counter(result.get("byteLength"), 1) || BrokerValues.exactLong(result.get("byteLength")) > 100L * 1024 * 1024) {
                throw invalidResponse();
            }
        } else if (!result.keySet().equals(Set.of("operationId", "preparationId", "offset", "totalBytes", "base64"))
                || !request.get("preparationId").equals(result.get("preparationId"))
                || !Objects.equals(BrokerValues.exactLong(request.get("offset")), BrokerValues.exactLong(result.get("offset")))
                || !counter(result.get("totalBytes"), 1) || BrokerValues.exactLong(result.get("totalBytes")) > 100L * 1024 * 1024
                || !(result.get("base64") instanceof String encoded) || encoded.length() > 349528) {
            throw invalidResponse();
        } else {
            try {
                int length = Base64.getDecoder().decode(encoded).length;
                if (length > 256 * 1024 || length < 1
                        || BrokerValues.exactLong(result.get("offset")) + length > BrokerValues.exactLong(result.get("totalBytes"))) {
                    throw invalidResponse();
                }
            } catch (IllegalArgumentException error) {
                throw invalidResponse();
            }
        }
    }

    private static boolean boundedText(Object value, int maximum) {
        return value instanceof String text && !text.isEmpty() && text.length() <= maximum && text.indexOf('\0') < 0;
    }

    private static boolean uuid(Object value) {
        return value instanceof String text && text.matches("(?i)[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}");
    }

    // 【補足】Skill のパスは .qwen/skills/ か .agents/skills/ 配下の相対パスに限る。空・"."・".." セグメントは不可。
    private static boolean skillPath(Object value) {
        return value instanceof String path && path.length() <= 4096 && path.indexOf('\0') < 0
                && (path.startsWith(".qwen/skills/") || path.startsWith(".agents/skills/"))
                && !path.contains("\\") && Arrays.stream(path.split("/", -1))
                        .noneMatch(segment -> segment.isEmpty() || segment.equals(".") || segment.equals(".."));
    }

    // 【補足】版数・カウンター用の整数チェック。minimum 以上かつ JS の安全な整数（2^53-1）以下。
    private static boolean counter(Object value, long minimum) {
        Long number = BrokerValues.exactLong(value);
        return number != null && number >= minimum && number <= 9_007_199_254_740_991L;
    }

    // 【補足】prepare に付随する MCP サーバー設定変更（追加・編集・削除・有効化・無効化・再読み込み・再起動）の検証。
    // 変更対象の serverId が、変更後の servers 一覧に必ず含まれていることも確認する（削除時も removed 状態で残る）。
    private static void mcpChange(Object value) {
        if (!(value instanceof Map<?, ?> change)
                || !change.keySet().equals(Set.of("action", "serverId", "expectedRevision", "servers"))
                || !Set.of("add", "edit", "remove", "enable", "disable", "reload", "restart").contains(String.valueOf(change.get("action")))
                || !identity(change.get("serverId")) || !counter(change.get("expectedRevision"), 0)
                || !(change.get("servers") instanceof List<?> servers)) {
            throw invalid();
        }
        mcpPins(servers, true);
        if (servers.stream().noneMatch(item -> change.get("serverId").equals(((Map<?, ?>) item).get("serverId")))) {
            throw invalid();
        }
    }

    // 【補足】MCP サーバーの pin 一覧の検証。selection=true（mcpChange の選択状態一覧）のときは state 列が必須で、
    // 件数上限・有効な（removed 以外の）エントリ 32 件まで・enabled は 16 件までを確認する。
    // selection=false（baseMcpServers）のときは state 列を持たない。serverId の重複は不可。
    private static void mcpPins(List<?> servers, boolean selection) {
        if (selection && servers.size() > ManagedExtensionRecords.MAX_MCP_SELECTION_ENTRIES) {
            throw invalid();
        }
        Set<String> ids = new HashSet<>();
        int enabled = 0;
        int selected = 0;
        for (Object item : servers) {
            if (!(item instanceof Map<?, ?> pin)
                    || !pin.keySet().equals(selection ? Set.of("serverId", "serverRevision", "definitionDigest", "state")
                            : Set.of("serverId", "serverRevision", "definitionDigest"))
                    || !identity(pin.get("serverId")) || !ids.add((String) pin.get("serverId"))
                    || !counter(pin.get("serverRevision"), 1) || !digest(pin.get("definitionDigest"))
                    || selection && !Set.of("enabled", "disabled", "removed").contains(String.valueOf(pin.get("state")))) {
                throw invalid();
            }
            // The selection capacity counts live entries only: retained removed
            // entries stay in the snapshot without consuming it.
            // 選択の上限（32 件）は有効なエントリだけを数える。保持されている removed エントリは
            // スナップショットに残るが、上限枠は消費しない。
            if (selection && !"removed".equals(pin.get("state")) && ++selected > 32) {
                throw invalid();
            }
            if ("enabled".equals(pin.get("state")) && ++enabled > 16) {
                throw invalid();
            }
        }
    }

    private static boolean identity(Object value) {
        return value instanceof String text && text.matches("[A-Za-z0-9._:-]{1,128}");
    }

    private static boolean digest(Object value) {
        return value instanceof String text && text.matches("[a-f0-9]{64}");
    }

    private static RuntimeBrokerException invalidResponse() {
        return new RuntimeBrokerException(502, "managed_extension_response_invalid", "Invalid Managed extension Runtime response.", false);
    }

    private static RuntimeBrokerException invalid() {
        return new RuntimeBrokerException(400, "runtime_control_operation_invalid", "Invalid Managed extension control.", false);
    }
}
