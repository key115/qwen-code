package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.SessionResyncRequired;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.autoconfigure.web.servlet.MockMvcPrint;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.web.servlet.MockMvc;

import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: 「再生下限（replay floor）」と「継続出力の撤回（retraction）」が、メッセージ一覧の
// カーソルやイベントストリーム（SSE）の境界とどう整合するかを検証する、Spring Boot 全体を起動する結合テスト。
// 用語:
//   - 公開イベント（ma_public_event）: Session ごとに連番 sequence を持つイベント列。クライアントは「after=連番」で続きを読む
//   - 投影（projection / materialize）: イベント列からメッセージ（items）一覧を組み立てる処理。materializeNextBatch() が進める
//   - 再生下限（replay floor）: 古いイベントを捨てた後、「ここより前からは再生できない」境界。
//     下限より前のカーソルで読もうとすると cursor_expired（409）や SSE の再同期要求（resync）になる
//   - 撤回（retractContinuationOutput）: Harness の復旧時に、前回のエポックで出力した未確定の出力を取り消す処理
//     （HarnessCoordinator の復旧処理から呼ばれる）。撤回すると投影の版（projection_version）が上がる
// @SpringBootTest の properties で H2 インメモリ DB を使い、Harness を無効化し、定期処理（ディスパッチ走査・投影）の
// 間隔を 1 時間にしてテスト中に勝手に動かないようにしている。MockMvc で実際の HTTP エンドポイントも叩く。
@SpringBootTest(
        properties = {
            "spring.datasource.url=jdbc:h2:mem:managed-replay-retract;MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
            "spring.datasource.driver-class-name=org.h2.Driver",
            "spring.datasource.username=sa",
            "spring.datasource.password=",
            "qwen.managed-agent.harness.enabled=false",
            "qwen.managed-agent.dispatch.scan-delay=1h",
            "qwen.managed-agent.events.materialize-interval=1h"
        })
@AutoConfigureMockMvc(print = MockMvcPrint.NONE)
class ReplayFloorRetractionTest {
    @Autowired private MockMvc mvc;
    @Autowired private ManagedAgentStore store;
    @Qualifier("managedJdbcTemplate")
    @Autowired private JdbcTemplate jdbc;
    @Autowired private ManagedAgentService service;
    @Autowired private SessionEventHub hub;
    @Autowired private ObjectMapper mapper;

    // 【補足】撤回がメッセージカーソルを無効化しつつ、ストリームの境界（再生下限・スナップショット位置）は保つことを検証する。手順:
    //   1. ターンを claim し、出力差分 2 件（source_key は "boot:epoch:i"）を追加・投影。1 件ずつのページで nextCursor を得る
    //   2. advanceReplayFloor(MAX) で下限を可能な限り上げる（ただし投影済み範囲内に丸められ、ターン開始より手前に留まる）
    //   3. エポック "epoch" の出力を撤回 → lastSequence は 1 つ進み（撤回イベント分）、下限は変わらず、
    //      スナップショット位置は撤回前の範囲（covered）、projection_version は +1
    //   4. 撤回前に得たカーソルで読むと message_projection_changed エラー（古い投影に基づくカーソルは使えない）
    //   5. 再投影後のメッセージ一覧には撤回された text-0 / text-1 が含まれない
    @Test
    void retractionInvalidatesMessageCursorsAndPreservesStreamBoundaries() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String session = session(tenant);
        var turn =
                store.insertTurnCommand(
                        tenant,
                        "SUBMIT_TURN",
                        UUID.randomUUID().toString(),
                        "digest-turn",
                        session,
                        List.of(),
                        "payload-turn");
        String owner = "owner";
        assertThat(store.claimTurn(tenant, session, turn.turnId(), owner, Duration.ofMinutes(1)))
                .isPresent();
        for (int i = 0; i < 2; i++) {
            store.appendPublicEventIfAbsent(
                    tenant,
                    session,
                    turn.turnId(),
                    "item.output_text.delta",
                    Map.of("itemId", "item-" + i, "text", "text-" + i),
                    false,
                    "boot:epoch:" + i);
        }
        store.materializeNextBatch(tenant, session, 100);
        var page = store.findMessagePage(tenant, session, null, 1, false);
        assertThat(page.nextCursor()).isNotNull();
        long covered = page.coveredSequence();
        long start =
                jdbc.queryForObject(
                        "SELECT MIN(sequence_id) FROM ma_public_event WHERE tenant_id = ?"
                                + " AND session_id = ? AND event_type = 'turn.accepted'",
                        Long.class,
                        tenant,
                        session);
        var raised = store.advanceReplayFloor(tenant, session, Long.MAX_VALUE);
        assertThat(raised.floorSequence()).isLessThan(start);
        long projection =
                jdbc.queryForObject(
                        "SELECT projection_version FROM ma_event_stream WHERE tenant_id = ?"
                                + " AND session_id = ? AND stream_kind = 'SESSION'",
                        Long.class,
                        tenant,
                        session);
        store.retractContinuationOutput(tenant, session, turn.turnId(), owner, "boot", "epoch");
        assertThat(store.requireSession(tenant, session).lastSequence()).isEqualTo(covered + 1);
        var rebuilt = store.findReplayWindow(tenant, session);
        assertThat(rebuilt.floorSequence()).isEqualTo(raised.floorSequence());
        assertThat(rebuilt.snapshotThroughSequence()).isEqualTo(covered);
        assertThat(
                        jdbc.queryForObject(
                                "SELECT projection_version FROM ma_event_stream WHERE tenant_id = ?"
                                        + " AND session_id = ? AND stream_kind = 'SESSION'",
                                Long.class,
                                tenant,
                                session))
                .isEqualTo(projection + 1);
        assertThatThrownBy(() -> store.findMessagePage(tenant, session, page.nextCursor(), 10, false))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("message_projection_changed"));
        store.materializeNextBatch(tenant, session, 100);
        assertThat(
                        store.findMessagePage(tenant, session, null, 100, false).items().stream()
                                .flatMap(item -> item.content().stream())
                                .map(part -> part.text())
                                .toList())
                .doesNotContain("text-0", "text-1");
    }

    // 【補足】下限を上げた後に公開イベントの行を DB から全削除しても（保持行が空）、期限切れの境界は失われないことを検証する:
    //   - REST: after=下限-1 は 409 cursor_expired、after=下限 は 200 で空データ
    //   - SSE: 下限より前から購読すると、イベントを流さずに resync（再同期要求: 下限とスナップショット位置付き）を送って完了する
    // 行が空だからといって「どこからでも読める」と扱うと、クライアントは欠落に気付かずに続きを読んでしまう。
    @Test
    void emptyRetainedEventRowsDoNotEraseAnExpiredCursorBoundary() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String session = session(tenant);
        for (int i = 0; i < 5; i++) {
            store.appendPublicEventIfAbsent(
                    tenant,
                    session,
                    "turn",
                    "test.progress",
                    Map.of("index", i),
                    false,
                    UUID.randomUUID().toString());
        }
        store.materializeNextBatch(tenant, session, 100);
        var window = store.advanceReplayFloor(tenant, session, Long.MAX_VALUE);
        assertThat(window.floorSequence()).isPositive();
        jdbc.update(
                "DELETE FROM ma_public_event WHERE tenant_id = ? AND session_id = ?",
                tenant,
                session);
        var response =
                mvc.perform(
                                EventStreams.events(tenant, session)
                                        .param("after", Long.toString(window.floorSequence() - 1)))
                        .andReturn()
                        .getResponse();
        assertThat(response.getStatus()).isEqualTo(409);
        JsonNode error = EventStreams.json(mapper, response).get("error");
        assertThat(error.get("code").asText()).isEqualTo("cursor_expired");
        var current =
                mvc.perform(
                                EventStreams.events(tenant, session)
                                        .param("after", Long.toString(window.floorSequence())))
                        .andReturn()
                        .getResponse();
        assertThat(current.getStatus()).isEqualTo(200);
        assertThat(EventStreams.json(mapper, current).get("data")).isEmpty();
        try (var executor = Executors.newCachedThreadPool()) {
            var expired = new EventStreams.RecordingEmitter();
            EventStreams.streams(service, hub, executor, expired)
                    .publicStream(tenant, null, session, window.floorSequence() - 1);
            assertThat(expired.completed.await(10, TimeUnit.SECONDS)).isTrue();
            assertThat(expired.ids).isEmpty();
            assertThat(expired.failed).isEmpty();
            assertThat(expired.resync)
                    .containsExactly(
                            new SessionResyncRequired(
                                    ManagedEventStreamService.RESYNC,
                                    session,
                                    window.floorSequence(),
                                    window.snapshotThroughSequence(),
                                    ManagedEventStreamService.RESYNC_ACTION));
        }
    }

    // 【補足】撤回されたメッセージが同じ itemId で再発行（reissue）された場合の items API（GET /v1/agents/sessions/{id}/items）:
    //   1. "old" エポックの出力を撤回すると、一覧から "withdrawn" が消える
    //   2. "new" エポックで同じ itemId の出力と turn.completed を追加・投影
    //   3. after=撤回前の連番（数値）で読むと、再発行されたメッセージ（text="new"）が 1 件だけ返る
    //   4. 撤回前に取得した不透明カーソル（frozen.nextCursor）で読むと 409 message_projection_changed
    // 数値の連番は再発行分を拾える一方、投影に紐づくカーソルは版の変化を検知して拒否する、という使い分けを確認している。
    @Test
    void itemsAfterWithdrawnSequenceIncludesReissuedMessageAndRejectsOldCursor() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String session = session(tenant);
        String turn =
                store.insertTurnCommand(
                                tenant,
                                "SUBMIT_TURN",
                                "turn",
                                "digest",
                                session,
                                List.of(),
                                "payload")
                        .turnId();
        store.claimTurn(tenant, session, turn, "owner", Duration.ofMinutes(1));
        store.appendPublicEventIfAbsent(
                tenant,
                session,
                turn,
                "item.output_text.delta",
                Map.of("itemId", "withdrawn", "text", "old"),
                false,
                "boot:old:1");
        store.materializeNextBatch(tenant, session, 100);
        var frozen = store.findMessagePage(tenant, session, null, 1, false);
        long oldSequence =
                store.findMessagePage(tenant, session, null, 100, false).items().stream()
                        .filter(item -> "withdrawn".equals(item.itemId()))
                        .findFirst()
                        .orElseThrow()
                        .firstSequence();
        store.retractContinuationOutput(tenant, session, turn, "owner", "boot", "old");
        store.materializeNextBatch(tenant, session, 100);
        var empty =
                mvc.perform(
                                org.springframework.test.web.servlet.request.MockMvcRequestBuilders
                                        .get("/v1/agents/sessions/{id}/items", session)
                                        .header(
                                                com.alibaba.qwen.code.managedagent.api
                                                        .TenantContextFilter.HEADER,
                                                tenant))
                        .andReturn()
                        .getResponse();
        assertThat(empty.getStatus()).isEqualTo(200);
        assertThat(EventStreams.json(mapper, empty).get("data").toString())
                .doesNotContain("withdrawn");
        store.appendPublicEventIfAbsent(
                tenant,
                session,
                turn,
                "item.output_text.delta",
                Map.of("itemId", "withdrawn", "text", "new"),
                false,
                "boot:new:1");
        store.appendPublicEventIfAbsent(
                tenant, session, turn, "turn.completed", Map.of(), true, "boot:new:2");
        store.materializeNextBatch(tenant, session, 100);
        var latest =
                mvc.perform(
                                org.springframework.test.web.servlet.request.MockMvcRequestBuilders
                                        .get("/v1/agents/sessions/{id}/items", session)
                                        .header(
                                                com.alibaba.qwen.code.managedagent.api
                                                        .TenantContextFilter.HEADER,
                                                tenant)
                                        .param("after", Long.toString(oldSequence)))
                        .andReturn()
                        .getResponse();
        assertThat(latest.getStatus()).isEqualTo(200);
        JsonNode data = EventStreams.json(mapper, latest).get("data");
        assertThat(data).hasSize(1);
        assertThat(data.get(0).get("id").asText()).isEqualTo("withdrawn");
        assertThat(data.get(0).get("content").get(0).get("text").asText()).isEqualTo("new");
        var old =
                mvc.perform(
                                org.springframework.test.web.servlet.request.MockMvcRequestBuilders
                                        .get("/v1/agents/sessions/{id}/items", session)
                                        .header(
                                                com.alibaba.qwen.code.managedagent.api
                                                        .TenantContextFilter.HEADER,
                                                tenant)
                                        .param("after", frozen.nextCursor()))
                        .andReturn()
                        .getResponse();
        assertThat(old.getStatus()).isEqualTo(409);
        assertThat(EventStreams.json(mapper, old).path("error").path("code").asText())
                .isEqualTo("message_projection_changed");
    }

    // 【補足】メッセージ（transcript）を読んだ後で下限が進んだ場合の再同期の流れを検証する:
    //   1. 3 件のメッセージを投影し、2 件だけ読む（hasMore=true）
    //   2. さらに "latest" を追加・投影してから、下限を最初の読み取り位置より先まで進める
    //   3. 最初の読み取り位置から SSE を購読すると resync が届く
    //   4. transcript を読み直すと、最新スナップショット位置まで含み "latest" も見える
    //   5. その後 "newer" が追加されても、古い方向へのページング（olderCursor）は現在の範囲を報告しつつ、
    //      "newer" を含めない（古いページを辿る間に新しいメッセージが紛れ込まない）
    @Test
    void floorAdvanceAfterMessageReadResynchronizesThroughTheLiveTranscript() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String session = session(tenant);
        for (int index = 0; index < 3; index++) {
            store.appendPublicEventIfAbsent(tenant, session, "turn",
                    "item.output_text.delta",
                    Map.of("itemId", "message-" + index, "text", "text-" + index),
                    false, "race-" + index);
        }
        store.materializeNextBatch(tenant, session, 100);
        var initial = service.transcript(tenant, null, session, null, 2);
        assertThat(initial.items()).hasSize(2);
        assertThat(initial.hasMore()).isTrue();
        store.appendPublicEventIfAbsent(tenant, session, "turn",
                "item.output_text.delta", Map.of("itemId", "latest", "text", "latest"),
                false, "race-latest");
        store.materializeNextBatch(tenant, session, 100);
        var window = store.advanceReplayFloor(tenant, session, Long.MAX_VALUE);
        assertThat(window.floorSequence()).isGreaterThan(initial.lastSequence());
        try (var executor = Executors.newCachedThreadPool()) {
            var expired = new EventStreams.RecordingEmitter();
            EventStreams.streams(service, hub, executor, expired)
                    .publicStream(tenant, null, session, initial.lastSequence());
            assertThat(expired.completed.await(10, TimeUnit.SECONDS)).isTrue();
            assertThat(expired.failed).isEmpty();
            assertThat(expired.resync).containsExactly(new SessionResyncRequired(
                    ManagedEventStreamService.RESYNC, session, window.floorSequence(),
                    window.snapshotThroughSequence(), ManagedEventStreamService.RESYNC_ACTION));
        }
        var reloaded = service.transcript(tenant, null, session, null, 2);
        assertThat(reloaded.lastSequence()).isEqualTo(window.snapshotThroughSequence());
        assertThat(reloaded.coveredSequence()).isEqualTo(reloaded.lastSequence());
        assertThat(reloaded.items()).extracting(item -> item.itemId()).contains("latest");
        store.appendPublicEventIfAbsent(tenant, session, "turn",
                "item.output_text.delta", Map.of("itemId", "newer", "text", "newer"),
                false, "race-newer");
        store.materializeNextBatch(tenant, session, 100);
        long currentCoverage = store.findMessageCoveredSequences(tenant, List.of(session)).get(session);
        var older = service.transcript(tenant, null, session, reloaded.olderCursor(), 2);
        assertThat(currentCoverage).isGreaterThan(reloaded.coveredSequence());
        assertThat(older.coveredSequence()).isEqualTo(currentCoverage);
        assertThat(older.lastSequence()).isEqualTo(currentCoverage);
        assertThat(older.items()).extracting(item -> item.itemId()).doesNotContain("newer");
    }

    // 【補足】テスト用ヘルパー: 指定テナントに新しい Session を作成し、その ID を返す。
    private String session(String tenant) {
        return store.insertSessionCommand(
                        tenant,
                        "CREATE_SESSION",
                        UUID.randomUUID().toString(),
                        "digest",
                        "qwen-code",
                        null,
                        null,
                        List.of(),
                        "payload")
                .sessionId();
    }
}
