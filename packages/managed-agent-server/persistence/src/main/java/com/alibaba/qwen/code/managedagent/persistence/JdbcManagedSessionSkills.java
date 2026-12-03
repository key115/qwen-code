package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.catalog.AgentDefinitionExtensions;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedConfigInstall;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionSkills;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.context.annotation.Lazy;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;

import java.io.IOException;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

// 【補足】このファイルの役割: セッション作成時に確定した「スキル（Skills）一覧のスナップショット」を保存・読み出す
// ManagedSessionSkills の JDBC 実装。スキルはエージェントが使える手順書・機能の束で、セッション作成後は変わらない（不変）。
// 保存先は専用テーブルではなく、セッション作成の受領記録（ma_request_receipt, namespace='SESSION_CREATE_ACTOR'）の result_json。
// JSON の版（version）:
// - v1: {version, skills, digest}（スキル一覧とそのダイジェスト）
// - v2: v1 に initialSelection（作成時に選んだ拡張機能の初期インストール指示）を加えたもの
// - v3: serverLoop=true（サーバー側ループ注入）付き。initialSelection の有無どちらもあり得る
// ダイジェストで改ざん・破損を検出し、異常なら 409（session_skills_conflict）にする。
// 呼び出し元: AgentSessionAdmissions / ChildSessionAdmissions（作成時の保存）、AgentSessionPolicies 等（読み出し）。
@Repository
public class JdbcManagedSessionSkills
        implements ManagedSessionSkills {
    private final JdbcTemplate jdbc;
    private final ObjectMapper json;
    private final RequestDigests digests;
    private final JdbcManagedAgentDefinitionStore definitions;
    // 【補足】@Lazy のフィールド注入は、Bean 同士の循環依存を避けるため（実際に使うときに初めて解決される）【推測】。
    @Autowired
    @Lazy
    private JdbcManagedExtensionRecordStore resources;

    public JdbcManagedSessionSkills(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc, @Qualifier("managedAgentObjectMapper") ObjectMapper json,
            RequestDigests digests, JdbcManagedAgentDefinitionStore definitions) {
        this.jdbc = jdbc;
        this.json = json;
        this.digests = digests;
        this.definitions = definitions;
    }

    // 【補足】起動時に渡されたリソース参照（JSON）から、コミット済みのスキル一覧リソースを読み出す。参照が null なら null。
    public List<Map<String, Object>> fromLaunchReference(String tenant, String session,
            JsonNode ref) {
        if (ref.isNull()) {
            return null;
        }
        var resource = resources.readCommittedResource(tenant, session, ref);
        if (!"managed-agent-skills".equals(resource.kind()) || resource.schemaVersion() != 1) {
            throw conflict();
        }
        try {
            return AgentDefinitionExtensions.sessionSkills(json.readValue(resource.bytes(), new TypeReference<List<Map<String, Object>>>() { }));
        } catch (ManagedAgentException error) {
            throw inConflictVocabulary(error);
        } catch (IOException error) {
            throw conflict(error);
        }
    }

    // 【補足】セッションで実際に有効なスキル一覧。保存済みスナップショットがあればそれを優先し、無ければ
    // ピン留めされたエージェント定義（agent definition）の skills から求める。定義も無ければ空リスト。
    public List<Map<String, Object>> effective(SessionRecord session) {
        List<Map<String, Object>> saved = snapshot(session.tenantId(), session.sessionId());
        if (saved != null) {
            return saved;
        }
        return session.agentDefinitionDigest() == null ? List.of()
                : AgentDefinitionExtensions.skills(definitions.pinnedContent(session).get("skills"),
                        session.workspace() != null);
    }

    public List<Map<String, Object>> snapshot(String tenant, String session) {
        return decode(creationJson(tenant, session), json, digests);
    }

    // 【補足】セッション作成の受領記録の result_json を読む。無ければ null、2 件以上は異常として 409。
    private String creationJson(String tenant, String session) {
        var rows = jdbc.query("SELECT result_json FROM ma_request_receipt WHERE namespace = 'SESSION_CREATE_ACTOR'"
                        + " AND tenant_id = ? AND session_id = ?",
                (row, index) -> row.getString("result_json"), tenant, session);
        if (rows.isEmpty()) {
            return null;
        }
        if (rows.size() != 1) {
            throw conflict();
        }
        return rows.getFirst();
    }

    // 【補足】保存 JSON を版ごとに検証してスキル一覧を取り出す。キー集合の完全一致とダイジェスト一致を確認し、
    // 想定外の項目や改ざんがあれば 409。skills が null の場合（v2/v3）は null を返す。
    static List<Map<String, Object>> decode(String value, ObjectMapper json, RequestDigests digests) {
        if (value == null) {
            return null;
        }
        try {
            var snapshot = json.readValue(value, new TypeReference<Map<String, Object>>() { });
            if (Integer.valueOf(3).equals(snapshot.get("version"))) {
                if (!Boolean.TRUE.equals(snapshot.get("serverLoop"))) {
                    throw conflict();
                }
                if (snapshot.containsKey("initialSelection")) {
                    requireCreationIntent(snapshot, json, digests, true);
                } else {
                    if (!snapshot.keySet().equals(Set.of("version", "skills", "serverLoop", "digest"))) {
                        throw conflict();
                    }
                    Map<String, Object> content = new LinkedHashMap<>();
                    content.put("skills", snapshot.get("skills"));
                    content.put("serverLoop", true);
                    if (!digests.digest(content).equals(snapshot.get("digest"))) {
                        throw conflict();
                    }
                }
                return snapshot.get("skills") == null ? null : AgentDefinitionExtensions.sessionSkills(snapshot.get("skills"));
            }
            if (Integer.valueOf(2).equals(snapshot.get("version"))) {
                requireCreationIntent(snapshot, json, digests, false);
                return snapshot.get("skills") == null ? null : AgentDefinitionExtensions.sessionSkills(snapshot.get("skills"));
            }
            if (!snapshot.keySet().equals(Set.of("version", "skills", "digest"))
                    || !Integer.valueOf(1).equals(snapshot.get("version"))) {
                throw conflict();
            }
            var skills = AgentDefinitionExtensions.sessionSkills(snapshot.get("skills"));
            if (skills.isEmpty() || !digests.digest(skills).equals(snapshot.get("digest"))) {
                throw conflict();
            }
            return skills;
        } catch (ManagedAgentException error) {
            throw inConflictVocabulary(error);
        } catch (Exception error) {
            throw conflict(error);
        }
    }

    // 【補足】サーバー側ループが注入されたセッションか（v3 かつ serverLoop=true）。先に decode() で全体の妥当性も検証する。
    public boolean serverLoopInjected(String tenant, String session) {
        String value = creationJson(tenant, session);
        decode(value, json, digests);
        return serverLoopMarker(value, json);
    }

    private static boolean serverLoopMarker(String value, ObjectMapper json) {
        if (value == null) {
            return false;
        }
        try {
            var snapshot = json.readValue(value, new TypeReference<Map<String, Object>>() { });
            return Integer.valueOf(3).equals(snapshot.get("version"))
                    && Boolean.TRUE.equals(snapshot.get("serverLoop"));
        } catch (Exception error) {
            throw conflict(error);
        }
    }

    // 【補足】作成時の拡張機能の初期選択（インストール指示）を返す。無ければ null。
    // operationId と actorKey がテナント:セッションから決定的に導出した値と一致することも確認する（なりすまし・流用防止）。
    public Map<String, Object> initialSelection(String tenant, String session) {
        String value = creationJson(tenant, session);
        if (value == null) {
            return null;
        }
        try {
            var snapshot = json.readValue(value, new TypeReference<Map<String, Object>>() { });
            boolean v3 = Integer.valueOf(3).equals(snapshot.get("version"));
            boolean v2 = Integer.valueOf(2).equals(snapshot.get("version"));
            if (!v2 && !(v3 && snapshot.containsKey("initialSelection"))) {
                decode(value, json, digests);
                return null;
            }
            Map<String, Object> command = requireCreationIntent(snapshot, json, digests, v3);
            String identity = tenant + ":" + session;
            if (!ManagedConfigInstall.derivedOperationId("managed-extension-initial:", identity).equals(command.get("operationId"))
                    || !DigestUtils.sha256Hex("managed-extension-initial:" + identity).equals(command.get("actorKey"))) {
                throw conflict();
            }
            return command;
        } catch (ManagedAgentException error) {
            throw inConflictVocabulary(error);
        } catch (IOException error) {
            throw conflict(error);
        }
    }

    // 【補足】拡張機能の初期選択を一度だけ保存する。既存スナップショットのスキルと serverLoop を引き継ぎ、v2 または v3 で書き直す。
    // UPDATE の条件に以前の値（previous）を含めるので、同時に他が書き換えていれば更新 0 件となり 409（楽観ロック）。
    public void saveInitialSelection(String tenant, String session,
            List<ManagedExtensionPackages.Pin> pins) {
        String previous = creationJson(tenant, session);
        List<Map<String, Object>> skills = decode(previous, json, digests);
        boolean serverLoop = serverLoopMarker(previous, json);
        if (initialSelection(tenant, session) != null) {
            throw conflict();
        }
        String identity = tenant + ":" + session;
        Map<String, Object> command = Map.of("operationId", ManagedConfigInstall.derivedOperationId("managed-extension-initial:", identity),
                "actorKey", DigestUtils.sha256Hex("managed-extension-initial:" + identity),
                "expectedRevision", 0, "extensions", json.convertValue(pins, new TypeReference<List<Map<String, Object>>>() { }));
        Map<String, Object> content = new LinkedHashMap<>();
        content.put("skills", skills);
        if (serverLoop) {
            content.put("serverLoop", true);
        }
        content.put("initialSelection", command);
        var snapshot = new LinkedHashMap<>(content);
        snapshot.put("version", serverLoop ? 3 : 2);
        snapshot.put("digest", digests.digest(content));
        try {
            String value = json.writeValueAsString(snapshot);
            if (jdbc.update("UPDATE ma_request_receipt SET result_json = ? WHERE namespace='SESSION_CREATE_ACTOR'"
                            + " AND tenant_id=? AND session_id=? AND (result_json IS NULL OR result_json=?)",
                    value, tenant, session, previous) != 1) {
                throw conflict();
            }
        } catch (JsonProcessingException error) {
            throw new IllegalStateException("Cannot save initial extension selection", error);
        }
    }

    // 【補足】initialSelection を含むスナップショット（v2/v3）の検証。キー集合・operationId（UUID 形式）・actorKey（SHA-256）・
    // expectedRevision=0・拡張機能ピンの形式・ダイジェストを確認し、initialSelection の中身（command）を返す。
    private static Map<String, Object> requireCreationIntent(Map<String, Object> snapshot, ObjectMapper json,
            RequestDigests digests, boolean withServerLoop) {
        Set<String> keys = withServerLoop
                ? Set.of("version", "skills", "serverLoop", "initialSelection", "digest")
                : Set.of("version", "skills", "initialSelection", "digest");
        if (!snapshot.keySet().equals(keys)
                || !(snapshot.get("initialSelection") instanceof Map<?, ?> raw)) {
            throw conflict();
        }
        if (withServerLoop && !Boolean.TRUE.equals(snapshot.get("serverLoop"))) {
            throw conflict();
        }
        @SuppressWarnings("unchecked")
        Map<String, Object> command = (Map<String, Object>) raw;
        if (!command.keySet().equals(Set.of("operationId", "actorKey", "expectedRevision", "extensions"))
                || !(command.get("operationId") instanceof String operation) || !operation.matches("[a-f0-9-]{36}")
                || !(command.get("actorKey") instanceof String actor) || !actor.matches("[a-f0-9]{64}")
                || !Integer.valueOf(0).equals(command.get("expectedRevision"))) {
            throw conflict();
        }
        ManagedConfigInstall.pins(json.valueToTree(command.get("extensions")));
        if (snapshot.get("skills") != null) {
            AgentDefinitionExtensions.sessionSkills(snapshot.get("skills"));
        }
        Map<String, Object> content = new LinkedHashMap<>();
        content.put("skills", snapshot.get("skills"));
        if (withServerLoop) {
            content.put("serverLoop", true);
        }
        content.put("initialSelection", command);
        if (!digests.digest(content).equals(snapshot.get("digest"))) {
            throw conflict();
        }
        return command;
    }

    public void save(String tenant, String session, List<Map<String, Object>> skills) {
        save(tenant, session, skills, false);
    }

    // 【補足】スキル一覧のスナップショットを保存する。result_json がまだ NULL のときだけ書ける（一度きり＝不変）。
    // serverLoopInjected なら v3、そうでなければ v1 の形式で保存する。
    public void save(String tenant, String session, List<Map<String, Object>> skills,
            boolean serverLoopInjected) {
        try {
            String value;
            if (serverLoopInjected) {
                Map<String, Object> content = new LinkedHashMap<>();
                content.put("skills", skills);
                content.put("serverLoop", true);
                var snapshot = new LinkedHashMap<>(content);
                snapshot.put("version", 3);
                snapshot.put("digest", digests.digest(content));
                value = json.writeValueAsString(snapshot);
            } else {
                value = json.writeValueAsString(Map.of("version", 1, "skills", skills,
                        "digest", digests.digest(skills)));
            }
            if (jdbc.update("UPDATE ma_request_receipt SET result_json = ? WHERE namespace = 'SESSION_CREATE_ACTOR'"
                            + " AND tenant_id = ? AND session_id = ? AND result_json IS NULL",
                    value, tenant, session) != 1) {
                throw conflict();
            }
        } catch (JsonProcessingException error) {
            throw new IllegalStateException("Cannot save Session Skills", error);
        }
    }

    private static ManagedAgentException conflict() {
        return new ManagedAgentException(409, "session_skills_conflict",
                "The immutable Session Skills snapshot is invalid.");
    }

    private static ManagedAgentException conflict(Throwable cause) {
        return new ManagedAgentException(409, "session_skills_conflict",
                "The immutable Session Skills snapshot is invalid.", cause);
    }

    // Keep a corrupt stored snapshot inside this class's conflict vocabulary:
    // sessionSkills raises the admission code agent_definition_unsupported,
    // which would blame the caller's definition for a fault in the server's own
    // committed row. The caller-supplied definition path keeps that admission
    // code; only readers of stored bytes normalize through here.
    // 保存済みスナップショットの破損には、このクラスが定める競合コードを使う。sessionSkills は受け入れ
    // 用の agent_definition_unsupported を返すが、サーバー自身のコミット済み行の不備を呼び出し元の定義
    // の誤りにしてしまう。呼び出し元が指定した定義の経路は元の受け入れコードを保ち、保存済みバイト列の
    // 読み取り側だけがここで正規化する。
    private static ManagedAgentException inConflictVocabulary(ManagedAgentException error) {
        return "session_skills_conflict".equals(error.getCode()) ? error : conflict(error);
    }
}
