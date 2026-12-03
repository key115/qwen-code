package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionProjection.TaskProjection;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionAdmissionStore;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionLineage;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore.TaskPage;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore.TaskRow;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore.TaskTarget;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.Test;

import java.util.List;
import java.util.Optional;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: ManagedAgentTraceService.list() の単体テスト。
// このサービスは、親 Session が起動した「子エージェント呼び出し（task / child run）」の一覧を、
// 診断（トレース）用の JSON ページとして返す。検証の観点:
//   - 親 Session の直接の呼び出しだけを返し、キーセット方式のカーソル（ページング位置）を読者・Session に束縛する
//   - 子 Session の ID は、読者に読み取り権限があり、かつ DB 上の親子関係が一致したときだけ公開する
//   - 呼び出し記録からは短い説明（description）だけをコピーし、プロンプト本文など機密を漏らさない
//   - 認可を最初に行い、limit やカーソルの不正値は DB を読む前に拒否する
// 依存（ManagedAgentService, ManagedExtensionRecordStore, SessionAdmissionStore）は Mockito の mock、JSON は Jackson。
class ManagedAgentTraceServiceTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private final ManagedAgentService sessions = mock(ManagedAgentService.class);
    private final ManagedExtensionRecordStore records = mock(ManagedExtensionRecordStore.class);
    private final SessionAdmissionStore lineage = mock(SessionAdmissionStore.class);
    private final ManagedAgentTraceService service = new ManagedAgentTraceService(sessions, records, lineage, JSON);

    // 【補足】limit=1 で 2 ページに分けて取得する。1 ページ目は hasMore=true と nextCursor を返し、
    // そのカーソルで 2 ページ目（最後）を取ると nextCursor=null・hasMore=false になる。
    // カーソルは (作成時刻 20, taskId) のキーセットで、別の読者（"other"）や別の親 Session で使うと
    // invalid_cursor になる → 他人のカーソルを流用して一覧を覗けないことを保証する。
    // readRevision は JavaScript の安全な整数範囲を超えうるので文字列で返す点も確認している【推測】。
    @Test
    void returnsOnlyDirectInvocationsAndBindsTheKeysetCursorToTheReaderAndSession() {
        TaskRow first = task("b", 20);
        TaskRow second = task("a", 20);
        when(records.listChildTasks("tenant", "parent", null, null, 1)).thenReturn(new TaskPage(List.of(first), true));
        when(records.listChildTasks("tenant", "parent", 20L, first.taskId(), 1)).thenReturn(new TaskPage(List.of(second), false));
        when(records.diagnosticReadRevision("tenant", "parent")).thenReturn("9007199254740999");
        target(first, null);
        target(second, null);
        var page = service.list("tenant", "actor", "parent", null, 1);
        assertThat(page.path("scope").asText()).isEqualTo("direct-invocations");
        assertThat(page.path("readRevision").asText()).isEqualTo("9007199254740999");
        assertThat(page.path("items")).hasSize(1);
        assertThat(page.at("/items/0/taskId").asText()).isEqualTo(first.taskId());
        assertThat(page.at("/items/0/childSessionId").isNull()).isTrue();
        assertThat(page.path("hasMore").asBoolean()).isTrue();
        String cursor = page.path("nextCursor").asText();
        var last = service.list("tenant", "actor", "parent", cursor, 1);
        assertThat(last.at("/items/0/taskId").asText()).isEqualTo(second.taskId());
        assertThat(last.path("nextCursor").isNull()).isTrue();
        assertThat(last.path("hasMore").asBoolean()).isFalse();
        assertThatThrownBy(() -> service.list("tenant", "other", "parent", cursor, 1))
                .hasFieldOrPropertyWithValue("code", "invalid_cursor");
        assertThatThrownBy(() -> service.list("tenant", "actor", "other", cursor, 1))
                .hasFieldOrPropertyWithValue("code", "invalid_cursor");
        verifyNoInteractions(lineage);
    }

    // 【補足】子 Session ID を公開する条件を 3 段階で確認する:
    //   1. 親子関係（lineage）が一致し、子 Session の読み取り権限もある → childSessionId を返す
    //   2. DB 上の親が別 Session（"other"）→ ID を隠し、availability=partial にする
    //   3. 子 Session の権限チェックが 404 で失敗 → ID を隠し、coverageReasons に child_unavailable を付ける
    // 記録上の childSessionId を鵜呑みにすると、権限のない Session の ID が漏れる恐れがあるため。
    @Test
    void exposesAChildOnlyAfterItsOwnAuthorizationAndPersistedRelationshipMatch() {
        TaskRow task = task("c", 10);
        when(records.listChildTasks("tenant", "parent", null, null, 20)).thenReturn(new TaskPage(List.of(task), false));
        target(task, "child");
        when(lineage.findChildLineage("tenant", "child")).thenReturn(new SessionLineage("parent", "parent", "run", 1));
        var allowed = service.list("tenant", "actor", "parent", null, 20);
        assertThat(allowed.at("/items/0/childSessionId").asText()).isEqualTo("child");
        verify(sessions).requireReadableSession("tenant", "actor", "child");
        when(lineage.findChildLineage("tenant", "child")).thenReturn(new SessionLineage("other", "other", "run", 1));
        var unrelated = service.list("tenant", "actor", "parent", null, 20);
        assertThat(unrelated.at("/items/0/childSessionId").isNull()).isTrue();
        assertThat(unrelated.path("availability").asText()).isEqualTo("partial");
        when(sessions.requireReadableSession("tenant", "actor", "child"))
                .thenThrow(new ManagedAgentException(404, "session_not_found", "Not found"));
        var denied = service.list("tenant", "actor", "parent", null, 20);
        assertThat(denied.at("/items/0/childSessionId").isNull()).isTrue();
        assertThat(denied.at("/items/0/state").asText()).isEqualTo("running");
        assertThat(denied.path("coverageReasons").toString()).contains("child_unavailable");
    }

    // 【補足】呼び出し記録のリソースに prompt（機密になりうる本文）や inputRef があっても、
    // 出力には description だけが入ることを確認する。また、対象（TaskTarget）が見つからない・取得時に 409 になる場合も
    // 項目自体は一覧に残し、availability=partial や invocation_unavailable で「情報が欠けている」ことを示す。
    @Test
    void copiesOnlyTheBoundedDescriptionAndKeepsMissingChildRecordsVisible() {
        TaskRow task = task("d", 1);
        ObjectNode body = target(task, null);
        body.putObject("inputRef").put("byteLength", 50);
        when(records.readRecordResource(eq("tenant"), eq("parent"), any()))
                .thenReturn(JSON.createObjectNode().put("description", "Inspect the build").put("prompt", "secret prompt"));
        when(records.listChildTasks("tenant", "parent", null, null, 5)).thenReturn(new TaskPage(List.of(task), false));
        var result = service.list("tenant", "actor", "parent", null, 5);
        assertThat(result.at("/items/0/description").asText()).isEqualTo("Inspect the build");
        assertThat(result.toString()).doesNotContain("secret prompt", "inputRef");
        when(records.findTaskTargetByRecord("tenant", "parent", task.domain(), task.recordId())).thenReturn(Optional.empty());
        var missing = service.list("tenant", "actor", "parent", null, 5);
        assertThat(missing.path("items")).hasSize(1);
        assertThat(missing.at("/items/0/description").isNull()).isTrue();
        assertThat(missing.path("availability").asText()).isEqualTo("partial");
        when(records.findTaskTargetByRecord("tenant", "parent", task.domain(), task.recordId()))
                .thenThrow(new ManagedAgentException(409, "resource_unavailable", "Unavailable"));
        var unavailable = service.list("tenant", "actor", "parent", null, 5);
        assertThat(unavailable.path("items")).hasSize(1);
        assertThat(unavailable.path("coverageReasons").toString()).contains("invocation_unavailable");
    }

    // 【補足】親 Session が読めない（404）なら、レコードストアや lineage を一切読まずにエラーにする。
    // limit は 1〜100 のみ有効（0 と 101 は invalid_limit）、デコードできないカーソルは invalid_cursor。
    // どれも DB 読み取りの前に弾くことを verifyNoInteractions で確認している。
    @Test
    void authorizesTheParentBeforeAnyRepositoryReadAndRejectsInvalidBounds() {
        when(sessions.requireReadableSession("tenant", "actor", "parent"))
                .thenThrow(new ManagedAgentException(404, "session_not_found", "Not found"));
        assertThatThrownBy(() -> service.list("tenant", "actor", "parent", null, 20))
                .hasFieldOrPropertyWithValue("code", "session_not_found");
        verifyNoInteractions(records, lineage);
        for (int limit : new int[] {0, 101}) {
            assertThatThrownBy(() -> service.list("tenant", "actor", "other", null, limit))
                    .hasFieldOrPropertyWithValue("code", "invalid_limit");
        }
        assertThatThrownBy(() -> service.list("tenant", "actor", "other", "not-a-cursor", 20))
                .hasFieldOrPropertyWithValue("code", "invalid_cursor");
        verifyNoInteractions(records, lineage);
    }

    // 【補足】テスト用ヘルパー: 指定タスクの呼び出し対象（TaskTarget）を mock に登録し、その本文 JSON を返す。
    // 呼び出し側は返り値の ObjectNode を書き換えて本文の内容を追加できる。
    private ObjectNode target(TaskRow task, String child) {
        ObjectNode body = JSON.createObjectNode().put("childSessionId", child).put("depth", 1);
        when(records.findTaskTargetByRecord("tenant", "parent", task.domain(), task.recordId()))
                .thenReturn(Optional.of(new TaskTarget("child_run", "run", "child_agent", "running", 1, body)));
        return body;
    }

    // 【補足】テスト用ヘルパー: "task_" + 同じ文字 64 個の taskId を持つ実行中タスク行を作る。time は作成・更新時刻。
    private static TaskRow task(String digit, long time) {
        return new TaskRow("task_" + digit.repeat(64), "child_agent", new TaskProjection("running", "running_attached", null, time, time, null), "private-resource", "child_run", "run");
    }
}
