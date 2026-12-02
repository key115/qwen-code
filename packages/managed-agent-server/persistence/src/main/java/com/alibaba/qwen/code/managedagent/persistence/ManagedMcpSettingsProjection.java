package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedConfigInstall;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionRecords;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionRecords.InvalidRecordException;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.StoredResource;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.JsonNode;
import org.springframework.jdbc.core.JdbcTemplate;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.function.Function;

/**
 * The MCP-settings domain projection of the Stage H commit: the latest settings revision's
 * session-record row and the resource-reference closure its configuration names. Extracted from
 * {@link JdbcManagedExtensionRecordStore} so that store stays within the class-size ratchet; the
 * projection rides the same commit transaction and the shared reference/body checks still live on
 * the store. Package config accumulates its retained closure across revisions, while a legacy
 * settings revision replaces its single projection row (R2-5).
 *
 * Stage H のコミットに含まれる MCP 設定ドメインの射影。最新設定リビジョンの Session レコード行
 * と、その設定が示すリソース参照を推移的にたどった集合からなる。JdbcManagedExtensionRecordStore
 * がクラスサイズの制約内に収まるように切り出した。射影は同じコミットトランザクションに参加し、
 * 参照と本体の共通検査はストアに残す。パッケージ設定はリビジョンをまたいで保持対象の参照先を蓄積
 * し、旧形式の設定はリビジョンごとに一つの射影行を置き換える（R2-5）。
 */
class ManagedMcpSettingsProjection {
    private static final Set<String> RETAINED_REFERENCE_KINDS = Set.of(
            "managed-config_install", "managed-extension-config-bundle",
            "managed-extension-contributions", "managed-extension-root",
            "managed-extension-stage-ack", "managed-extension-enable-ack");

    private final JdbcTemplate jdbc;
    private final AgentStateStore sessions;

    ManagedMcpSettingsProjection(JdbcTemplate jdbc, AgentStateStore sessions) {
        this.jdbc = jdbc;
        this.sessions = sessions;
    }

    void project(String tenantId, String workspaceId, String sessionId, JsonNode payload,
            Function<String, StoredResource> resources, long sequence, long occurredAt, String[] lines) {
        JdbcManagedExtensionRecordStore.require(sessions != null, "Configuration management admission is unavailable");
        JsonNode ref = payload.get("recordRef");
        StoredResource resource = resources.apply(ref.get("resourceId").textValue());
        JdbcManagedExtensionRecordStore.requireReference(resource, ref);
        JsonNode settings = JdbcManagedExtensionRecordStore.readBody(resource);
        try {
            ManagedMcpSettings.require(settings);
        } catch (InvalidRecordException error) {
            throw JdbcManagedExtensionRecordStore.rejected(error.getMessage());
        }
        JdbcManagedExtensionRecordStore.require(settings.get("operationId").equals(payload.get("operationId")), "Configuration command identity conflicts");
        JsonNode previous = ManagedMcpSettings.find(jdbc, tenantId, sessionId);
        if (ManagedConfigInstall.isPackageConfig(settings)) {
            sessions.requireConfigurationCommit(tenantId, workspaceId, sessionId, settings);
            try {
                ManagedConfigInstall.successor(previous, settings);
            } catch (InvalidRecordException error) {
                throw JdbcManagedExtensionRecordStore.rejected(error.getMessage());
            }
            requireConfigurationBinding(settings, lines);
        } else {
            JdbcManagedExtensionRecordStore.require(!ManagedConfigInstall.isPackageConfig(previous), "Legacy MCP writes cannot replace package configuration");
            sessions.requireMcpSettingsCommit(tenantId, workspaceId, sessionId);
        }
        Long settledAt = ManagedConfigInstall.barrier(settings) ? null : occurredAt;
        long revision = settings.get("revision").longValue();
        JdbcManagedExtensionRecordStore.require(revision == (previous == null ? 1 : previous.get("revision").longValue() + 1), "MCP settings revision conflicts");
        String ownerRef = JdbcManagedExtensionRecordStore.sessionRecordOwnerRef(
                sessionId, ManagedMcpSettings.DOMAIN, ManagedMcpSettings.RECORD_ID);
        if (previous == null) {
            jdbc.update("INSERT INTO ma_session_record (record_kind, tenant_id, workspace_id,"
                            + " session_id, domain, record_id, revision, record_resource_id, gmt_create, settled_at, first_sequence)"
                            + " VALUES ('DOMAIN', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", tenantId, workspaceId,
                    sessionId, ManagedMcpSettings.DOMAIN, ManagedMcpSettings.RECORD_ID, revision, resource.resourceId(),
                    occurredAt, settledAt, sequence);
        } else {
            JsonNode predecessor = settings.get("previousRecordRef");
            String previousResource = jdbc.queryForObject("SELECT record_resource_id FROM ma_session_record"
                    + " WHERE tenant_id=? AND session_id=? AND domain=? AND record_id=?", String.class,
                    tenantId, sessionId, ManagedMcpSettings.DOMAIN, ManagedMcpSettings.RECORD_ID);
            JdbcManagedExtensionRecordStore.require(previousResource.equals(predecessor.path("resourceId").asText()), "MCP settings predecessor conflicts");
            JdbcManagedExtensionRecordStore.requireReference(resources.apply(previousResource), predecessor);
            jdbc.update("UPDATE ma_session_record SET revision=?, record_resource_id=?, settled_at=?"
                    + " WHERE tenant_id=? AND session_id=? AND domain=? AND record_id=? AND revision=?",
                    revision, resource.resourceId(), settledAt, tenantId, sessionId,
                    ManagedMcpSettings.DOMAIN, ManagedMcpSettings.RECORD_ID, revision - 1);
        }
        if (ManagedConfigInstall.isPackageConfig(settings)) {
            // Package config accumulates across revisions: the retained seed
            // stops the closure walk from re-projecting resources an earlier
            // revision already pinned.
            // パッケージ設定はリビジョンをまたいで蓄積する。すでに保持しているリソースを探索の初期集合に
            // することで、以前のリビジョンが固定済みのリソースを再び射影せずに済む。
            Set<String> retained = new HashSet<>(jdbc.queryForList(
                    "SELECT resource_id FROM ma_resource_ref WHERE tenant_id=? AND session_id=? AND owner_kind='SESSION_RECORD'"
                            + " AND owner_ref=?",
                    String.class, tenantId, sessionId, ManagedSchemaKeys.identity(ownerRef)));
            if (retained.add(resource.resourceId())) {
                JdbcManagedExtensionRecordStore.referenceProjectionResource(jdbc, ownerRef, revision, tenantId, workspaceId,
                        sessionId, resource.resourceId());
            }
            // A sealed writer cannot rely on its old journal to retain the
            // recovery resources named by the active package configuration.
            // 封印済みの書き込み側は、有効なパッケージ設定が指定する復旧用リソースの保持を以前のジャーナル
            // に頼れない。
            retainPackageConfiguration(ownerRef, revision, tenantId, workspaceId,
                    sessionId, settings, resources, retained);
        } else {
            // Legacy MCP settings need no closure: replace the superseded
            // projection row so the key keeps exactly one row instead of
            // accumulating one per revision for the Session's whole life (R2-5).
            // 旧形式の MCP 設定では参照を推移的にたどる必要がない。古くなった射影行を置き換え、Session
            // の存続期間中リビジョンごとに行を増やさず、各キーの行を常に一つに保つ（R2-5）。
            jdbc.update("DELETE FROM ma_resource_ref WHERE tenant_id=? AND session_id=? AND owner_kind='SESSION_RECORD'"
                    + " AND owner_ref=?", tenantId, sessionId, ManagedSchemaKeys.identity(ownerRef));
            JdbcManagedExtensionRecordStore.referenceProjectionResource(jdbc, ownerRef, revision, tenantId, workspaceId,
                    sessionId, resource.resourceId());
        }
    }

    // Resources are immutable per (scope, resourceId) and every settings revision links its
    // predecessor, so a resource retained by an earlier commit already pins its whole reference
    // closure: the walk only has to name the resources this commit adds, probing existence once
    // per level instead of per resource and leaving the rows it already wrote untouched.
    // リソースは (scope, resourceId) ごとに不変であり、各設定リビジョンは直前のリビジョンを参照する。
    // そのため、以前のコミットが保持したリソースは、そこからたどれるすべての参照先もすでに固定して
    // いる。今回のコミットで増えたリソースだけを挙げればよく、存在確認をリソースごとから階層ごとに
    // 一度にまとめ、既存の行は書き換えずに済む。
    private void retainPackageConfiguration(String ownerRef, long revision,
            String tenantId, String workspaceId, String sessionId, JsonNode settings,
            Function<String, StoredResource> resources, Set<String> retained) {
        List<JsonNode> level = configurationReferences(settings);
        while (!level.isEmpty()) {
            Map<String, JsonNode> candidates = new LinkedHashMap<>();
            for (JsonNode ref : level) {
                if (ref != null && !ref.isNull()
                        && retained.add(ref.path("resourceId").asText())) {
                    candidates.put(ref.path("resourceId").asText(), ref);
                }
            }
            level = new ArrayList<>();
            if (candidates.isEmpty()) {
                continue;
            }
            Set<String> existing = existingResources(tenantId, sessionId, candidates.keySet());
            for (Map.Entry<String, JsonNode> candidate : candidates.entrySet()) {
                String resourceId = candidate.getKey();
                if (!existing.contains(resourceId)) {
                    continue;
                }
                StoredResource resource = resources.apply(resourceId);
                JdbcManagedExtensionRecordStore.requireReference(resource, candidate.getValue());
                JdbcManagedExtensionRecordStore.referenceProjectionResource(jdbc, ownerRef, revision, tenantId, workspaceId,
                        sessionId, resourceId);
                if (RETAINED_REFERENCE_KINDS.contains(resource.kind())) {
                    level.addAll(packageReferences(resource.kind(), JdbcManagedExtensionRecordStore.readBody(resource)));
                }
            }
        }
    }

    private static List<JsonNode> configurationReferences(JsonNode settings) {
        List<JsonNode> refs = new ArrayList<>();
        for (String field : List.of("previousBundleRef", "restoresBundleRef", "bundleRef",
                "rootSnapshotRef", "previousRecordRef")) {
            refs.add(settings.get(field));
        }
        for (String field : List.of("stageAckRefs", "enableAckRefs")) {
            for (JsonNode ref : settings.path(field)) {
                refs.add(ref);
            }
        }
        return refs;
    }

    private static List<JsonNode> packageReferences(String kind, JsonNode body) {
        if ("managed-config_install".equals(kind)) {
            return configurationReferences(body);
        }
        List<JsonNode> refs = new ArrayList<>();
        if ("managed-extension-config-bundle".equals(kind)) {
            for (JsonNode entry : body.path("packages")) {
                refs.add(entry.get("contributionsRef"));
            }
        } else if ("managed-extension-contributions".equals(kind)) {
            for (JsonNode part : body.path("parts")) {
                refs.add(part);
            }
        } else {
            refs.add(body.get("rootSnapshotRef"));
            refs.add(body.get("bundleRef"));
        }
        return refs;
    }

    private Set<String> existingResources(String tenantId, String sessionId, Set<String> resourceIds) {
        String placeholders = String.join(",",
                Collections.nCopies(resourceIds.size(), "?"));
        List<Object> args = new ArrayList<>();
        args.add(tenantId);
        args.add(sessionId);
        args.addAll(resourceIds);
        return new HashSet<>(jdbc.queryForList(
                "SELECT resource_id FROM ma_resource WHERE tenant_id = ? AND session_id = ?"
                        + " AND resource_id IN (" + placeholders + ")",
                String.class, args.toArray()));
    }

    private static void requireConfigurationBinding(JsonNode settings, String[] lines) {
        List<JsonNode> bindings = Arrays.stream(lines).map(ManagedExtensionRecordStore::parse)
                .filter(Objects::nonNull).map(line -> line.path("managedSession"))
                .filter(event -> "config.bound".equals(event.path("kind").asText())).map(event -> event.path("payload")).toList();
        if (!"committed".equals(settings.path("phase").asText())) {
            JdbcManagedExtensionRecordStore.require(bindings.isEmpty(), "Only a committed configuration may bind");
            return;
        }
        JdbcManagedExtensionRecordStore.require(bindings.size() == 1, "Configuration binding must commit atomically");
        JsonNode binding = bindings.getFirst();
        ManagedExtensionRecords.closed(binding, Set.of("revision", "previousRevision", "bundleRef", "rootSnapshotRef"), "Configuration binding");
        JdbcManagedExtensionRecordStore.require(binding.path("revision").equals(settings.get("configRevision"))
                && (settings.path("previousConfigRevision").asLong() == 0
                        ? binding.path("previousRevision").isNull() : binding.path("previousRevision").equals(settings.get("previousConfigRevision")))
                && binding.get("bundleRef").equals(settings.get("bundleRef"))
                && binding.get("rootSnapshotRef").equals(settings.get("rootSnapshotRef")), "Configuration binding conflicts");
    }
}
