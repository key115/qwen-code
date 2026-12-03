package com.alibaba.qwen.code.managedagent;
// 【補足】このファイルの役割: Session に対する拡張機能（extension）設定の「受付（admission）」規則を、
// Spring Boot を起動した状態（H2 の MySQL 互換モード）で検証する結合寄りのテスト。
// - 拡張設定の適用は config_install レコード（preparing → prepared → committed → active）として Session ジャーナルに記録される
//   （段階の詳細は ManagedConfigInstallContractTest を参照）。
// - ここでは「どのツールプロファイルの Session なら適用できるか」「子 Session 実行中や committed 状態のとき
//   他の操作をどう止めるか」「復旧に必要なリソース参照（ma_resource_ref）が正しく保持されるか」を確認する。
// - ExtensionRecordJournal（同ディレクトリのテスト用ヘルパー）で、Harness が書くのと同じ形式のジャーナルトランザクションをコミットする。
// ManagedExtensionConfigurationMySqlIT がこのクラスを継承し、同じテストを MySQL で再実行する。

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitResource;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedMcpSettings;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.util.AopTestUtils;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.UUID;

import static org.assertj.core.api.Assertions.*;

@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:managed-extension-admission;MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver", "spring.datasource.username=sa", "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false"
})
class ManagedExtensionConfigurationAdmissionTest {
    // 【補足】@Autowired で Spring コンテナから Bean を注入する（Java の DI。コンストラクタ注入ではなくフィールド注入）。
    // @Qualifier は同じ型の Bean が複数あるときに名前で選ぶための指定。
    @Autowired private JdbcManagedSessionStore store;
    @Autowired private AgentStateStore sessions;
    @Qualifier("managedJdbcTemplate")
    @Autowired private JdbcTemplate jdbc;
    @Autowired private ObjectMapper json;
    @Qualifier("managedAgentTransactionManager")
    @Autowired private PlatformTransactionManager transactionManager;

    // 【補足】AgentStateStore は Spring の AOP プロキシ（トランザクション等）に包まれているため、
    // AopTestUtils で中身の実オブジェクトを取り出し、workspaceFilesEnabled フラグをリフレクションで true にする。
    // テストに必要な「ストア側の受付分岐」だけを有効化するための操作。
    @BeforeEach
    void enableOnlyTheStoreAdmissionBranch() {
        Object target = AopTestUtils.getUltimateTargetObject(sessions);
        com.alibaba.qwen.code.managedagent.VerificationFixtures.setAgentStoreField(target, "workspaceFilesEnabled", true);
    }

    // 【補足】canApplyExtensions() が、ツールプロファイル FILES / READ / SHELL / SHELL_V3 の Session では true、
    // FILES_V3 では false を返すことを確認する（作成時に許した Session が適用時に拒否される食い違いを防ぐ）。
    @Test
    void canApplyMatchesTheDefaultReadAndPublicShellProfilesButRejectsFilesV3() {
        String workspace = registerWorkspace();
        String id = UUID.randomUUID().toString();
        publicJournal(id, workspace);
        // Every public Shell revision creation admits must also apply: shell/3
        // dropped from this set is admitted at creation and refused at apply.
        // 作成時に受け付ける公開 Shell リビジョンは、すべて適用時にも受け付けなければならない。
        // この集合から shell/3 を落とすと、作成時には通るのに適用時に拒否される。
        for (String profile : List.of(WorkspaceToolProfiles.FILES, WorkspaceToolProfiles.READ,
                WorkspaceToolProfiles.SHELL, WorkspaceToolProfiles.SHELL_V3)) {
            jdbc.update("UPDATE ma_session SET tool_profile = ? WHERE tenant_id = ? AND session_id = ?", profile, "tenant",
                    id.getBytes(StandardCharsets.UTF_8));
            assertThat(sessions.canApplyExtensions(sessions.findSessionById(id).orElseThrow())).isTrue();
        }
        jdbc.update("UPDATE ma_session SET tool_profile = ? WHERE tenant_id = ? AND session_id = ?", WorkspaceToolProfiles.FILES_V3, "tenant",
                id.getBytes(StandardCharsets.UTF_8));
        assertThat(sessions.canApplyExtensions(sessions.findSessionById(id).orElseThrow())).isFalse();
    }

    // 【補足】親 Session に実行中の子 Session（child_agent、状態 admitted）があるとき:
    // 1. 親への変更を伴う拡張管理（mutation=true）と、設定の確定（requireConfigurationCommit）は session_context_busy で拒否。
    //    読み取りのみ（mutation=false）は許可。子が古い設定のまま動いている最中に設定を差し替えないため。
    // 2. 同じワークスペースの兄弟 Session（sibling）は影響を受けない（ブロックは Session 単位）。
    // 3. 子を cancelled（未開始が証明された取消）にすると、親の変更操作も再び許可される。
    @Test
    void liveChildBlocksBothOperatorSelectionAndConfigurationCommitButNotASiblingSession() throws Exception {
        String workspace = registerWorkspace();
        String parent = UUID.randomUUID().toString();
        String sibling = UUID.randomUUID().toString();
        var journal = publicJournal(parent, workspace);
        publicJournal(sibling, workspace);
        ObjectNode child = ManagedChildRunRecordContractTest.fixtures().required("templates").required("child_agent").deepCopy();
        child.put("childRunId", "live-child").put("rootSessionId", parent);
        byte[] inputBytes = "{}".getBytes(StandardCharsets.UTF_8);
        var input = new CommitResource("child-input", "managed-input", 1, inputBytes.length, DigestUtils.sha256Hex(inputBytes),
                Base64.getEncoder().encodeToString(inputBytes));
        child.putObject("inputRef").put("resourceId", input.resourceId()).put("kind", input.kind()).put("schemaVersion", input.schemaVersion())
                .put("byteLength", input.byteLength()).put("digest", input.digest());
        commitChild(journal, child, input, "admitted", 1_000);
        String operation = UUID.randomUUID().toString();
        ObjectNode content = ManagedConfigInstallContractTest.record(ManagedConfigInstallContractTest.content("nullable_preparing"), 1);
        assertBusy(() -> transaction(() -> sessions.requireExtensionManagement("tenant", "actor", parent, operation, true)));
        assertThatCode(() -> transaction(() -> sessions.requireExtensionManagement("tenant", "actor", parent, operation, false))).doesNotThrowAnyException();
        assertBusy(() -> transaction(() -> {
            sessions.requireConfigurationCommit("tenant", workspace, parent, content);
            return null;
        }));
        assertThatCode(() -> transaction(() -> sessions.requireExtensionManagement("tenant", "actor", sibling, operation, true))).doesNotThrowAnyException();
        assertThatCode(() -> transaction(() -> {
            sessions.requireConfigurationCommit("tenant", workspace, sibling, content);
            return null;
        })).doesNotThrowAnyException();
        child.put("stopRequested", true).put("stopReason", "stop_requested");
        ((ObjectNode) child.required("run")).put("state", "cancelled").put("execution", "not_started_proven");
        ((ObjectNode) child.path("run").required("delivery")).put("state", "cancelled");
        commitChild(journal, child, input, "cancelled", 1_001);
        assertThatCode(() -> transaction(() -> sessions.requireExtensionManagement("tenant", "actor", parent, operation, true))).doesNotThrowAnyException();
    }

    // 【補足】子実行（child_run）レコードを、ExtensionRecordJournal 経由で 1 トランザクションとしてコミットする補助メソッド。
    // commit() で書き込み、committed() でコミット完了を記録する 2 段階になっている。
    private void commitChild(ExtensionRecordJournal journal, ObjectNode child, CommitResource input, String phase, long occurredAt) {
        var request = journal.request("commitDomainRecord", "live-child:" + phase, ExtensionRecordJournal.bytes(child), occurredAt,
                event -> ((ObjectNode) event.path("payload")).put("operationId", "live-child"), records -> records,
                0, "child_run", List.of(input));
        journal.commit(request);
        journal.committed(request);
    }

    // 【補足】committed 段階の記録には「設定のバインド（config.bound イベント）」を同じトランザクションで含める必要がある:
    // 1. preparing → prepared までは普通にコミットできる。
    // 2. committed をバインド無しでコミット → 拒否、リビジョン不一致（99）のバインド付き → 拒否。どちらも MCP 設定は prepared のまま。
    // 3. 正しいバインド付きなら成功し、その Session はブロック状態（blocked=true）になる。兄弟 Session はブロックされない。
    // 4. ブロック中の Session に新たな拡張管理を行うと session_config_recovery_required で拒否される。
    @Test
    void committedPhaseRequiresAtomicMatchingConfigBindingAndItsBarrierStaysSessionScoped() throws Exception {
        String workspace = registerWorkspace();
        String id = UUID.randomUUID().toString();
        String sibling = UUID.randomUUID().toString();
        var journal = publicJournal(id, workspace);
        publicJournal(sibling, workspace);
        ObjectNode preparing = phase("nullable_preparing", 1, null);
        commit(journal, id, workspace, preparing, false, false);
        ObjectNode prepared = phase("prepared", 2, preparing);
        commit(journal, id, workspace, prepared, false, false);
        ObjectNode committed = phase("prepared", 3, prepared).put("phase", "committed");
        assertThatThrownBy(() -> commit(journal, id, workspace, committed, false, false)).isInstanceOf(ManagedAgentException.class);
        assertThat(ManagedMcpSettings.find(jdbc, "tenant", id).path("phase").asText()).isEqualTo("prepared");
        assertThatThrownBy(() -> commit(journal, id, workspace, committed, true, true)).isInstanceOf(ManagedAgentException.class);
        assertThat(ManagedMcpSettings.find(jdbc, "tenant", id).path("phase").asText()).isEqualTo("prepared");
        commit(journal, id, workspace, committed, true, false);
        assertThat(transaction(() -> com.alibaba.qwen.code.managedagent.persistence.PersistenceTestAccess.blocked(jdbc, "tenant", id))).isTrue();
        assertThat(transaction(() -> com.alibaba.qwen.code.managedagent.persistence.PersistenceTestAccess.blocked(jdbc, "tenant", sibling))).isFalse();
        assertThatCode(() -> transaction(() -> sessions.requireExtensionManagement("tenant", "actor", sibling, UUID.randomUUID().toString(), true))).doesNotThrowAnyException();
        assertThatThrownBy(() -> transaction(() -> sessions.requireExtensionManagement("tenant", "actor", id, UUID.randomUUID().toString(), true)))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("session_config_recovery_required"));
    }

    // 【補足】拡張パッケージ設定のリソース連鎖（設定バンドル → contributions マニフェスト → その part）を作り、
    // preparing → prepared → committed → active まで進めた後、ma_resource_ref（リソースの参照カウント代わりの表）に
    // バンドル・マニフェスト・part と、過去段階のレコード本体がすべて SESSION_RECORD 所有として残っていることを確認する。
    // 障害時に前の設定へ戻す（recoverPrevious）には、これらのリソースが削除されずに残っている必要があるため（閉包＝closure の保持）。
    @Test
    void packageConfigProjectionRetainsItsRecoveryResourceClosure() throws Exception {
        String workspace = registerWorkspace();
        String id = UUID.randomUUID().toString();
        var journal = publicJournal(id, workspace);
        byte[] partBytes = "{\"commands\":[]}".getBytes(StandardCharsets.UTF_8);
        var part = new CommitResource("part", "managed-extension-contributions-part", 1,
                partBytes.length, DigestUtils.sha256Hex(partBytes), Base64.getEncoder().encodeToString(partBytes));
        ObjectNode manifest = json.createObjectNode().put("kind", "managed-extension-contributions")
                .put("formatVersion", 1).put("byteLength", partBytes.length).put("digest", part.digest());
        manifest.putArray("parts").addObject().put("resourceId", part.resourceId()).put("kind", part.kind())
                .put("schemaVersion", 1).put("byteLength", part.byteLength()).put("digest", part.digest());
        byte[] manifestBytes = ExtensionRecordJournal.bytes(manifest);
        var contributions = new CommitResource("contributions", "managed-extension-contributions", 1,
                manifestBytes.length, DigestUtils.sha256Hex(manifestBytes), Base64.getEncoder().encodeToString(manifestBytes));
        ObjectNode bundle = json.createObjectNode();
        bundle.putArray("packages").addObject().putObject("contributionsRef")
                .put("resourceId", contributions.resourceId()).put("kind", contributions.kind())
                .put("schemaVersion", 1).put("byteLength", contributions.byteLength()).put("digest", contributions.digest());
        byte[] bundleBytes = ExtensionRecordJournal.bytes(bundle);
        var bundleResource = new CommitResource("bundle", "managed-extension-config-bundle", 1,
                bundleBytes.length, DigestUtils.sha256Hex(bundleBytes), Base64.getEncoder().encodeToString(bundleBytes));
        ObjectNode bundleRef = json.createObjectNode().put("resourceId", bundleResource.resourceId())
                .put("kind", bundleResource.kind()).put("schemaVersion", 1)
                .put("byteLength", bundleResource.byteLength()).put("digest", bundleResource.digest());
        ObjectNode inheritedRef = json.createObjectNode().put("resourceId", "inherited-baseline")
                .put("kind", "managed-extension-config-bundle").put("schemaVersion", 1)
                .put("byteLength", 2).put("digest", DigestUtils.sha256Hex("{}"));
        List<CommitResource> resources = new ArrayList<>(resources());
        resources.removeIf(resource -> resource.resourceId().equals("bundle"));
        resources.addAll(List.of(bundleResource, contributions, part));
        ObjectNode preparing = phase("nullable_preparing", 1, null).set("previousBundleRef", inheritedRef);
        commit(journal, id, workspace, preparing, false, false, resources);
        ObjectNode prepared = (ObjectNode) phase("prepared", 2, preparing).set("bundleRef", bundleRef);
        prepared.set("previousBundleRef", inheritedRef);
        commit(journal, id, workspace, prepared, false, false, resources);
        ObjectNode committed = (ObjectNode) phase("prepared", 3, prepared).put("phase", "committed")
                .set("bundleRef", bundleRef);
        committed.set("previousBundleRef", inheritedRef);
        commit(journal, id, workspace, committed, true, false, resources);
        ObjectNode active = (ObjectNode) phase("active", 4, committed).set("bundleRef", bundleRef);
        active.set("previousBundleRef", inheritedRef);
        commit(journal, id, workspace, active, false, false, resources);

        assertThat(jdbc.queryForList("SELECT resource_id FROM ma_resource_ref"
                        + " WHERE owner_kind='SESSION_RECORD'", String.class))
                .contains(bundleResource.resourceId(), contributions.resourceId(), part.resourceId(),
                        ExtensionRecordJournal.resourceId(ExtensionRecordJournal.bytes(preparing)),
                        ExtensionRecordJournal.resourceId(ExtensionRecordJournal.bytes(prepared)),
                        ExtensionRecordJournal.resourceId(ExtensionRecordJournal.bytes(committed)));
    }

    // 【補足】リソース参照の投影が「差分だけ追加」されることを確認する:
    // 1. preparing をコミット後、既存の参照行の gmt_create を目印の値（12345）に書き換えておく。
    // 2. prepared をコミットしても、目印の行は同数のまま（＝既存行を消して作り直していない）。
    // 3. 新しいリソース ID は追加され、全体として重複が無い。
    @Test
    void packageConfigProjectionGrowsByDeltaWithoutRewritingRetainedRows() throws Exception {
        String workspace = registerWorkspace();
        String id = UUID.randomUUID().toString();
        var journal = publicJournal(id, workspace);
        byte[] partBytes = "{\"commands\":[]}".getBytes(StandardCharsets.UTF_8);
        var part = new CommitResource("part", "managed-extension-contributions-part", 1,
                partBytes.length, DigestUtils.sha256Hex(partBytes), Base64.getEncoder().encodeToString(partBytes));
        ObjectNode manifest = json.createObjectNode().put("kind", "managed-extension-contributions")
                .put("formatVersion", 1).put("byteLength", partBytes.length).put("digest", part.digest());
        manifest.putArray("parts").addObject().put("resourceId", part.resourceId()).put("kind", part.kind())
                .put("schemaVersion", 1).put("byteLength", part.byteLength()).put("digest", part.digest());
        byte[] manifestBytes = ExtensionRecordJournal.bytes(manifest);
        var contributions = new CommitResource("contributions", "managed-extension-contributions", 1,
                manifestBytes.length, DigestUtils.sha256Hex(manifestBytes), Base64.getEncoder().encodeToString(manifestBytes));
        ObjectNode bundle = json.createObjectNode();
        bundle.putArray("packages").addObject().putObject("contributionsRef")
                .put("resourceId", contributions.resourceId()).put("kind", contributions.kind())
                .put("schemaVersion", 1).put("byteLength", contributions.byteLength()).put("digest", contributions.digest());
        byte[] bundleBytes = ExtensionRecordJournal.bytes(bundle);
        var bundleResource = new CommitResource("bundle", "managed-extension-config-bundle", 1,
                bundleBytes.length, DigestUtils.sha256Hex(bundleBytes), Base64.getEncoder().encodeToString(bundleBytes));
        ObjectNode bundleRef = json.createObjectNode().put("resourceId", bundleResource.resourceId())
                .put("kind", bundleResource.kind()).put("schemaVersion", 1)
                .put("byteLength", bundleResource.byteLength()).put("digest", bundleResource.digest());
        ObjectNode inheritedRef = json.createObjectNode().put("resourceId", "inherited-baseline")
                .put("kind", "managed-extension-config-bundle").put("schemaVersion", 1)
                .put("byteLength", 2).put("digest", DigestUtils.sha256Hex("{}"));
        List<CommitResource> resources = new ArrayList<>(resources());
        resources.removeIf(resource -> resource.resourceId().equals("bundle"));
        resources.addAll(List.of(bundleResource, contributions, part));
        ObjectNode preparing = phase("nullable_preparing", 1, null).set("previousBundleRef", inheritedRef);
        commit(journal, id, workspace, preparing, false, false, resources);

        byte[] session = id.getBytes(StandardCharsets.UTF_8);
        long sentinel = 12345L;
        int firstCount = jdbc.update("UPDATE ma_resource_ref SET gmt_create = ?"
                + " WHERE owner_kind='SESSION_RECORD' AND session_id = ?", sentinel, session);
        assertThat(firstCount).isPositive();
        List<String> firstIds = jdbc.queryForList("SELECT resource_id FROM ma_resource_ref"
                + " WHERE owner_kind='SESSION_RECORD' AND session_id = ?", String.class, session);

        ObjectNode prepared = (ObjectNode) phase("prepared", 2, preparing).set("bundleRef", bundleRef);
        prepared.set("previousBundleRef", inheritedRef);
        commit(journal, id, workspace, prepared, false, false, resources);

        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource_ref"
                        + " WHERE owner_kind='SESSION_RECORD' AND session_id = ? AND gmt_create = ?",
                        Integer.class, session, sentinel)).isEqualTo(firstCount);
        List<String> secondIds = jdbc.queryForList("SELECT resource_id FROM ma_resource_ref"
                + " WHERE owner_kind='SESSION_RECORD' AND session_id = ?", String.class, session);
        assertThat(secondIds).containsAll(firstIds)
                .contains(bundleResource.resourceId(), contributions.resourceId(), part.resourceId());
        assertThat(secondIds.size()).isGreaterThan(firstIds.size());
        // R2-8 / R2-5: the retained seed must keep every recovery resource
        // projected exactly once across revisions. If the dedupe is lost, the
        // prepared commit re-projects a resource the preparing commit already
        // retained and its id appears a second time — projection growth would
        // then track the revision count instead of the delta.
        // R2-8／R2-5。保持する初期データは、リビジョンをまたいでも各復旧リソースを正確に 1 回だけ投影
        // する。重複排除が失われると、preparing のコミットで保持済みのリソースを prepared のコミットで再
        // 投影し、同じ ID が 2 回現れる。投影の大きさが差分ではなくリビジョン数に応じて増えてしまう。
        assertThat(secondIds).doesNotHaveDuplicates();
    }

    private void commit(ExtensionRecordJournal journal, String id, String workspace, ObjectNode body,
            boolean binding, boolean mismatch) {
        commit(journal, id, workspace, body, binding, mismatch, resources());
    }

    // 【補足】config_install レコードを 1 件コミットする補助メソッド。
    // - binding=true のとき、ジャーナルの 2 行目に config.bound イベント（設定がこの Session に結び付いたことを示す）を差し込む。
    //   records は改行区切りの行（JSON Lines）で、1 行目の直後（cut の位置）に挿入している。
    // - mismatch=true のときは、そのイベントのリビジョンをわざと 99 にして不一致を作る。
    private void commit(ExtensionRecordJournal journal, String id, String workspace, ObjectNode body,
            boolean binding, boolean mismatch, List<CommitResource> resources) {
        String operation = body.path("operationId").asText();
        var request = journal.request("commitDomainRecord", operation + ":phase:" + body.path("revision").asLong(), ExtensionRecordJournal.bytes(body), 1000,
                event -> ((ObjectNode) event.path("payload")).put("operationId", operation), records -> {
                    if (!binding) {
                        return records;
                    }
                    ObjectNode event = json.createObjectNode().put("v", 1).put("sequence", journal.committedSequence() + 2)
                            .put("eventId", "config-bound:" + body.path("revision").asLong()).put("kind", "config.bound").put("occurredAt", 1000);
                    event.putObject("sessionKey").put("tenantId", "tenant").put("workspaceId", workspace).put("sessionId", id);
                    ObjectNode payload = event.putObject("payload").put("revision", mismatch ? 99 : body.path("configRevision").asLong());
                    payload.putNull("previousRevision").set("bundleRef", body.get("bundleRef"));
                    payload.set("rootSnapshotRef", body.get("rootSnapshotRef"));
                    int cut = records.indexOf('\n') + 1;
                    return records.substring(0, cut) + ExtensionRecordJournal.line(id, "managed_session_event_v1", event) + records.substring(cut);
                }, binding ? 1 : 0, "config_install", resources);
        journal.commit(request);
        journal.committed(request);
    }

    // 【補足】共有フィクスチャの内容 name からリビジョン revision のレコードを作る。previous があれば
    // previousRecordRef にそのレコード本体のハッシュ参照を入れ、各参照のダイジェストはダミーリソース "{}" のものに揃える。
    private ObjectNode phase(String name, long revision, JsonNode previous) throws Exception {
        ObjectNode body = ManagedConfigInstallContractTest.record(ManagedConfigInstallContractTest.content(name), revision);
        if (previous != null) {
            byte[] bytes = ExtensionRecordJournal.bytes(previous);
            body.putObject("previousRecordRef").put("resourceId", ExtensionRecordJournal.resourceId(bytes)).put("kind", "managed-config_install")
                    .put("schemaVersion", 1).put("byteLength", bytes.length).put("digest", DigestUtils.sha256Hex(bytes));
        }
        for (String field : List.of("rootSnapshotRef", "bundleRef")) {
            if (!body.path(field).isNull()) {
                ((ObjectNode) body.path(field)).put("digest", DigestUtils.sha256Hex("{}"));
            }
        }
        for (String field : List.of("stageAckRefs", "enableAckRefs")) {
            for (JsonNode ref : body.path(field)) {
                ((ObjectNode) ref).put("digest", DigestUtils.sha256Hex("{}"));
            }
        }
        return body;
    }

    // 【補足】レコードが参照するダミーリソース（中身 "{}"）一式。root=ルートスナップショット、bundle=設定バンドル、
    // hstage/rstage・henable/renable は Harness 側・Runtime 側の配置（stage）／有効化（enable）確認応答と思われる【推測】。
    private List<CommitResource> resources() {
        List<CommitResource> resources = new ArrayList<>();
        for (String id : List.of("root", "bundle", "hstage", "rstage", "henable", "renable")) {
            resources.add(new CommitResource(id, "managed-test", 1, 2, DigestUtils.sha256Hex("{}"), Base64.getEncoder().encodeToString("{}".getBytes(StandardCharsets.UTF_8))));
        }
        return resources;
    }

    // 【補足】新しいワークスペースを登録し、actor に OPERATOR 権限を付けて ID を返す。
    private String registerWorkspace() {
        String workspace = UUID.randomUUID().toString();
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id, display_name, config_ref, policy_ref, state)"
                        + " VALUES ('tenant', ?, 1, 'storage', ?, ?, ?, 'ACTIVE')", workspace, workspace, WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role) VALUES ('tenant', ?, ?, 'OPERATOR')", workspace, "actor".getBytes(StandardCharsets.UTF_8));
        return workspace;
    }

    // 【補足】ジャーナルを開いて Session を作成し、その Session を「公開（PUBLIC）のワークスペース Shell Session」に書き換える。
    // 公開ルートで作るのと同じ列値を直接 UPDATE で用意している。
    private ExtensionRecordJournal publicJournal(String id, String workspace) {
        var journal = new ExtensionRecordJournal(store, "tenant", workspace, id).open();
        jdbc.update("UPDATE ma_session SET session_kind='PUBLIC', agent_id='qwen-code', workspace_id=?, workspace_generation=1, workspace_storage_id='storage',"
                + " cwd_relative='.', context_config_ref=?, context_revision=1, workspace_config_ref=?, workspace_policy_ref=?, creator_actor_key=?,"
                + " tool_profile='hosted-workspace-shell/1' WHERE tenant_id=? AND session_id=?", workspace, WorkspaceExecutionProfile.CONTEXT_CONFIG_REF,
                WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF, "actor".getBytes(StandardCharsets.UTF_8),
                "tenant".getBytes(StandardCharsets.UTF_8), id.getBytes(StandardCharsets.UTF_8));
        return journal;
    }

    // 【補足】transaction: 処理をトランザクション内で実行。assertBusy: session_context_busy で拒否されることを確認する。
    private <T> T transaction(java.util.function.Supplier<T> work) { return new TransactionTemplate(transactionManager).execute(status -> work.get()); }
    private void assertBusy(org.assertj.core.api.ThrowableAssert.ThrowingCallable work) {
        assertThatThrownBy(work).isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("session_context_busy"));
    }
}
