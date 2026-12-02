package com.alibaba.qwen.code.managedagent.channel;

import com.alibaba.qwen.code.managedagent.contracts.channel.ChannelAdapterModels.ChannelPolicy;
import com.alibaba.qwen.code.managedagent.contracts.channel.ChannelAdapterModels.ClaimResponse;
import com.alibaba.qwen.code.managedagent.contracts.channel.ChannelAdapterModels.ClaimedDelivery;
import com.alibaba.qwen.code.managedagent.contracts.channel.ChannelAdapterModels.ClaimedSegment;
import com.alibaba.qwen.code.managedagent.contracts.channel.ChannelAdapterModels.DeliveryView;
import com.alibaba.qwen.code.managedagent.contracts.channel.ChannelAdapterModels.InboundAdmission;
import com.alibaba.qwen.code.managedagent.contracts.channel.ChannelAdapterModels.InboundAttachment;
import com.alibaba.qwen.code.managedagent.contracts.channel.ChannelAdapterModels.InboundEventRequest;
import com.alibaba.qwen.code.managedagent.contracts.channel.ChannelAdapterModels.ReceiptRequest;
import com.alibaba.qwen.code.managedagent.contracts.channel.ChannelAdapterModels.RegisterChannelRequest;
import com.alibaba.qwen.code.managedagent.contracts.channel.ChannelAdapterModels.ResendResponse;
import com.alibaba.qwen.code.managedagent.contracts.channel.ChannelAdapterModels.RouteScope;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ChannelDeliveryRepository;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ChannelSegmentRepository;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ChannelSegmentRepository.SegmentLedger;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionRecords;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicChannel;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicChannelDelivery;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicChannelDeliverySegment;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicList;
import com.alibaba.qwen.code.managedagent.persistence.JdbcChannelDeliveryRepository;
import com.alibaba.qwen.code.managedagent.persistence.JdbcChannelInstanceStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcChannelRouteRepository;
import com.alibaba.qwen.code.managedagent.persistence.JdbcChannelSegmentRepository;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicLong;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.junit.jupiter.api.Assertions.assertThrows;

/**
 * H5b/H5c: the control plane's channel service against the real stores on
 * H2 and a recording Hosted Harness that answers the channel operations
 * the way the hosted funnel does.
 *
 * H5b／H5c。H2 上の本物のストアと呼び出しを記録する Hosted Harness を使い、コントロールプレーン
 * のチャネルサービスを検証する。Harness はホスト型の共通経路と同じようにチャネル操作に応答する。
 */
@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:managed-channel-service;"
                + "MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa",
        "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false"
})
class ManagedChannelServiceTest {
    private static final String TENANT = UUID.randomUUID().toString();
    private static final String WORKSPACE = "ws-channel";
    private static final String ACTOR = "channel-owner";
    /** Per test: the H2 database outlives the test, and generations only move forward.
     * H2 データベースはテスト終了後も残り、世代は前にしか進まないので、テストごとに設定する。
     */
    private String channel;

    @Autowired
    private JdbcChannelInstanceStore instances;

    @Autowired
    private ManagedAgentService sessions;

    @Autowired
    private JdbcManagedWorkspaceRegistry workspaces;

    @Autowired
    private ObjectMapper mapper;

    @Autowired
    private @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc;

    private RecordingHarness harness;
    private AtomicLong clock;
    private ManagedChannelService service;
    private JdbcChannelSegmentRepository segmentLedger;

    @BeforeEach
    void setUp() {
        jdbc.update("INSERT IGNORE INTO ma_workspace (tenant_id,"
                        + " workspace_id, workspace_generation, storage_id,"
                        + " display_name, config_ref, policy_ref, state)"
                        + " VALUES (?, ?, 1, 'storage', 'Workspace', ?, ?,"
                        + " 'ACTIVE')",
                TENANT, WORKSPACE,
                com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile.CONFIG_REF,
                com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("INSERT IGNORE INTO ma_workspace_access (tenant_id,"
                        + " workspace_id, actor_id, role)"
                        + " VALUES (?, ?, ?, 'OPERATOR')",
                TENANT, WORKSPACE, ACTOR.getBytes(StandardCharsets.UTF_8));
        channel = "mail-" + UUID.randomUUID();
        harness = new RecordingHarness(new Projection() {
            @Override
            public void deliveryState(String sessionId, String deliveryId,
                    String state) {
                // The Session store materializes the committed revision's
                // delivery line in the same transaction — and the segment
                // receipts in the record body; the recording Harness mirrors
                // both projections. The partial revision carries the receipts
                // committed so far, not only the delivered one.
                // セッションストアは、コミットしたリビジョンの配送行を同じトランザクションで反映し、
                // 各セグメントの受領記録はレコード本体に書く。記録用 Harness はこの両方の投影を再現する。
                // partial のリビジョンには最後に配送した分だけでなく、その時点までにコミットされた受領記録が
                // すべて入る。
                jdbc.update("UPDATE ma_session_record"
                                + " SET delivery_state = ? WHERE tenant_id = ?"
                                + " AND session_id = ? AND record_id = ?",
                        state, TENANT, sessionId, deliveryId);
                if ("delivered".equals(state) || "partial".equals(state)) {
                    mirrorReceiptIntoRecord(sessionId, deliveryId);
                }
            }

            @Override
            public void commitDelivery(String sessionId, String deliveryId,
                    List<Map<String, Object>> segments) {
                commitDeliveryRecord(sessionId, deliveryId, segments);
            }
        });
        clock = new AtomicLong(1_000_000L);
        segmentLedger = new JdbcChannelSegmentRepository(jdbc);
        service = new ManagedChannelService(instances,
                new JdbcChannelRouteRepository(jdbc),
                new JdbcChannelDeliveryRepository(jdbc), segmentLedger,
                sessions, workspaces,
                harness, mapper, Duration.ofMinutes(10), clock::get);
        service.register(TENANT, channel, register(1));
    }

    private static RegisterChannelRequest register(long generation) {
        return new RegisterChannelRequest("email", "agent@example.com",
                generation, ACTOR, WORKSPACE, ".", new ChannelPolicy("email",
                        "allowlist", List.of("alice@example.com"),
                        "followup"));
    }

    private static InboundEventRequest event(long generation, String eventId,
            String text) {
        return new InboundEventRequest(generation, eventId, 1,
                new RouteScope("chat_thread", null, "alice@example.com",
                        "thread-1"),
                "alice@example.com", "alice@example.com", "thread-1",
                "Build status", text, List.of(), null);
    }

    @Test
    void admitsOneInputPerPlatformEventAndKeepsTwoEventsApart() {
        InboundAdmission first = service.submitInbound(TENANT, channel,
                event(1, "1700:42", "check the build"));
        assertThat(first.replayed()).isFalse();
        assertThat(first.inputId()).startsWith("chin-");
        assertThat(first.routeId()).startsWith("chrt-");
        assertThat(harness.operations).hasSize(1);
        assertThat(harness.operations.getFirst().get("kind"))
                .isEqualTo("submit_input");
        assertThat(harness.operations.getFirst().get("inputId"))
                .isEqualTo(first.inputId());
        // The route's Session exists, bound to the registered Workspace,
        // and the binding row names it.
        // ルートのセッションが存在し、登録済みワークスペースに関連付けられている。また、バインディング行
        // がそのセッションを指している。
        assertThat(instances.findBinding(TENANT, channel, first.routeId()))
                .isPresent()
                .get()
                .extracting(b -> b.sessionId())
                .isEqualTo(first.sessionId());
        assertThat(instances.sessionStatus(TENANT, first.sessionId()))
                .isEqualTo("ACTIVE");
        // The ingress row is admitted with the input it committed.
        // 受信行は、自身がコミットした入力とともに受理される。
        assertThat(route("1700:42").state()).isEqualTo("admitted");

        // A provider redelivery: the same identity, the same input, no
        // second Session and no second ingress row.
        // プロバイダーからの再配送では同じ識別情報で同じ入力に解決され、2 つ目のセッションも受信行も作ら
        // れない。
        InboundAdmission again = service.submitInbound(TENANT, channel,
                event(1, "1700:42", "check the build"));
        assertThat(again.inputId()).isEqualTo(first.inputId());
        assertThat(again.sessionId()).isEqualTo(first.sessionId());
        assertThat(again.replayed()).isTrue();
        assertThat(routes().size()).isEqualTo(1);

        // A second real message with identical text is a second input on
        // the same Session.
        // 実際に別のメッセージなら、本文が同じでも同じセッションの 2 件目の入力となる。
        InboundAdmission second = service.submitInbound(TENANT, channel,
                event(1, "1700:43", "check the build"));
        assertThat(second.inputId()).isNotEqualTo(first.inputId());
        assertThat(second.sessionId()).isEqualTo(first.sessionId());
        assertThat(second.routeId()).isEqualTo(first.routeId());
        assertThat(routes().size()).isEqualTo(2);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM"
                        + " ma_channel_binding WHERE tenant_id = ?"
                        + " AND channel_id = ?",
                Integer.class, TENANT, channel)).isEqualTo(1);
    }

    // A TAB in an inbound subject survives the producer chain's
    // [\r\n\0] sanitization, and the create route refuses control
    // characters in a title — folding them to spaces at the derivation
    // keeps the route's Session creatable instead of dropping the event as
    // a deterministic refusal the adapter never re-drives.
    @Test
    void bindsARouteWhoseSubjectCarriesAControlCharacter() {
        InboundAdmission admitted = service.submitInbound(TENANT, channel,
                new InboundEventRequest(1, "1700:99", 1,
                        new RouteScope("chat_thread", null,
                                "alice@example.com", "thread-9"),
                        "alice@example.com", "alice@example.com", "thread-9",
                        "Build\tstatus", "check the build", List.of(), null));
        assertThat(admitted.replayed()).isFalse();
        assertThat(instances.findBinding(TENANT, channel, admitted.routeId()))
                .isPresent();
        assertThat(jdbc.queryForObject("SELECT title FROM"
                        + " ma_session WHERE tenant_id = ?"
                        + " AND session_id = ?", String.class, TENANT,
                admitted.sessionId())).isEqualTo("email: Build status");
    }

    @Test
    void bindsARouteWhoseSenderIdCarriesAControlCharacter() {
        InboundAdmission admitted = service.submitInbound(TENANT, channel,
                new InboundEventRequest(1, "1700:98", 1,
                        new RouteScope("chat_thread", null,
                                "alice@example.com", "thread-8"),
                        "alice\t@example.com", "alice@example.com",
                        "thread-8", null, "check the build", List.of(),
                        null));
        assertThat(admitted.replayed()).isFalse();
        assertThat(instances.findBinding(TENANT, channel, admitted.routeId()))
                .isPresent();
        assertThat(jdbc.queryForObject("SELECT title FROM"
                        + " ma_session WHERE tenant_id = ?"
                        + " AND session_id = ?", String.class, TENANT,
                admitted.sessionId())).isEqualTo("email: alice @example.com");
    }

    // The platform name composes the same title and is validated only as
    // @NotBlank @Size(max = 64) at registration — no character class — so
    // a TAB in it refuses the route's Session exactly like an unfolded
    // subject, and with no binding row written every later event of the
    // route re-drives the same refusal: the platform folds too.
    @Test
    void bindsARouteWhosePlatformCarriesAControlCharacter() {
        String tabbed = "tab-" + UUID.randomUUID();
        service.register(TENANT, tabbed, new RegisterChannelRequest(
                "emai\til", "agent@example.com", 1, ACTOR, WORKSPACE, ".",
                new ChannelPolicy("emai\til", "allowlist",
                        List.of("alice@example.com"), "followup")));
        InboundAdmission admitted = service.submitInbound(TENANT, tabbed,
                new InboundEventRequest(1, "1700:97", 1,
                        new RouteScope("chat_thread", null,
                                "alice@example.com", "thread-7"),
                        "alice@example.com", "alice@example.com", "thread-7",
                        "Build status", "check the build", List.of(), null));
        assertThat(admitted.replayed()).isFalse();
        assertThat(instances.findBinding(TENANT, tabbed, admitted.routeId()))
                .isPresent();
        assertThat(jdbc.queryForObject("SELECT title FROM"
                        + " ma_session WHERE tenant_id = ?"
                        + " AND session_id = ?", String.class, TENANT,
                admitted.sessionId())).isEqualTo("emai il: Build status");
    }

    @Test
    void recoversAnAdmissionWhoseAnswerWasLost() {
        // The Harness committed, the control plane died before marking the
        // row admitted: the retry re-drives the same operation and the
        // Harness answers the original admission.
        // Harness がコミットした後、行を受理済みにする前にコントロールプレーンが停止した。
        // 再試行は同じ操作を再送し、Harness は最初の受付結果を返す。
        harness.loseAnswerOnce = true;
        assertThatThrownBy(() -> service.submitInbound(TENANT, channel,
                event(1, "1700:50", "hello")))
                .isInstanceOf(RuntimeException.class);
        assertThat(route("1700:50").state()).isEqualTo("staged");
        InboundAdmission retried = service.submitInbound(TENANT, channel,
                event(1, "1700:50", "hello"));
        assertThat(retried.replayed()).isTrue();
        assertThat(route("1700:50").state()).isEqualTo("admitted");
        assertThat(harness.operations).hasSize(2);
    }

    @Test
    void refusesAStaleOrUnregisteredGenerationAndADisconnectedChannel() {
        service.submitInbound(TENANT, channel, event(1, "1700:60", "one"));
        assertThatThrownBy(() -> service.submitInbound(TENANT, channel,
                event(2, "1800:1", "two")))
                .isInstanceOf(ManagedAgentException.class)
                .hasMessageContaining("account generation");
        // A re-key is registered first; then the old generation is stale.
        // 新しいキーで登録を先に済ませると、それまでの世代が古くなる。
        service.register(TENANT, channel, register(2));
        InboundAdmission rolled = service.submitInbound(TENANT, channel,
                event(2, "1800:1", "two"));
        assertThat(rolled.replayed()).isFalse();
        assertThatThrownBy(() -> service.submitInbound(TENANT, channel,
                event(1, "1700:61", "late")))
                .isInstanceOf(ManagedAgentException.class)
                .extracting(e -> ((ManagedAgentException) e).getCode())
                .isEqualTo("channel_generation_stale");
        assertThatThrownBy(() -> service.register(TENANT, channel,
                register(1)))
                .isInstanceOf(ManagedAgentException.class);
        service.disconnect(TENANT, channel);
        assertThatThrownBy(() -> service.submitInbound(TENANT, channel,
                event(2, "1800:2", "three")))
                .isInstanceOf(ManagedAgentException.class)
                .extracting(e -> ((ManagedAgentException) e).getCode())
                .isEqualTo("channel_disconnected");
        assertThatThrownBy(() -> service.submitInbound(TENANT, "missing",
                event(1, "1", "x")))
                .isInstanceOf(ManagedAgentException.class)
                .extracting(e -> ((ManagedAgentException) e).getCode())
                .isEqualTo("channel_not_found");
    }

    @Test
    void refusesAChannelActorWithTrailingSpaces() {
        RegisterChannelRequest padded = new RegisterChannelRequest("email",
                "agent@example.com", 1, ACTOR + " ", WORKSPACE, ".",
                new ChannelPolicy("email", "allowlist",
                        List.of("alice@example.com"), "followup"));
        assertThatThrownBy(() -> service.register(TENANT, "padded-actor",
                padded))
                .isInstanceOf(ManagedAgentException.class)
                .extracting(e -> ((ManagedAgentException) e).getCode())
                .isEqualTo("invalid_request");
        assertThat(instances.findInstance(TENANT, "padded-actor")).isEmpty();
    }

    @Test
    void claimsReceiptsAndSettlesDeliveriesThroughTheLedger() {
        InboundAdmission admitted = service.submitInbound(TENANT, channel,
                event(1, "1700:70", "please reply"));
        String deliveryId = admitted.inputId() + ":reply";
        plannedDelivery(admitted.sessionId(), deliveryId,
                admitted.routeId(), "The build is green.");

        ClaimResponse claimed = service.claimDeliveries(TENANT, channel, 16);
        assertThat(claimed.deliveries()).hasSize(1);
        ClaimedDelivery delivery = claimed.deliveries().getFirst();
        assertThat(delivery.deliveryId()).isEqualTo(deliveryId);
        assertThat(delivery.sessionId()).isEqualTo(admitted.sessionId());
        assertThat(delivery.text()).isEqualTo("The build is green.");
        assertThat(delivery.segments()).hasSize(1);
        assertThat(delivery.segments().getFirst().text())
                .isEqualTo("The build is green.");
        assertThat(service.ledger(TENANT, channel, deliveryId)).get()
                .extracting(row -> row.state()).isEqualTo("sending");
        assertThat(instances.findClaim(TENANT, channel, deliveryId))
                .isPresent();
        // The record is sending now, so a second claim finds nothing.
        // レコードはすでに sending なので、2 回目の処理権取得では対象が見つからない。
        assertThat(service.claimDeliveries(TENANT, channel, 16).deliveries())
                .isEmpty();

        DeliveryView delivered = service.receipt(TENANT, channel, deliveryId,
                new ReceiptRequest("accepted", 0, "<m1@example.com>",
                        1_750_000_000_000L));
        assertThat(delivered.state()).isEqualTo("delivered");
        assertThat(delivered.providerReceipt()).isEqualTo("<m1@example.com>");
        assertThat(harness.operations.getLast().get("kind"))
                .isEqualTo("segment_receipt");
        // A replayed receipt answers the same state.
        // 同じ受領記録を再送しても、同じ状態を返す。
        assertThat(service.receipt(TENANT, channel, deliveryId,
                new ReceiptRequest("accepted", 0, "<m1@example.com>",
                        1_750_000_000_000L)).state()).isEqualTo("delivered");

        PublicList<PublicChannelDelivery> listed = service.listDeliveries(
                TENANT, ACTOR, channel, null, 10);
        assertThat(listed.data()).extracting(PublicChannelDelivery::id)
                .containsExactly(deliveryId);
        assertThat(listed.data().getFirst().state()).isEqualTo("delivered");
        assertThat(service.getDelivery(TENANT, ACTOR, channel, deliveryId)
                .providerReceipt()).isEqualTo("<m1@example.com>");
        assertThatThrownBy(() -> service.getDelivery(TENANT, ACTOR, channel,
                "missing"))
                .isInstanceOf(ManagedAgentException.class)
                .extracting(e -> ((ManagedAgentException) e).getCode())
                .isEqualTo("delivery_not_found");
    }

    @Test
    void claimsAndReceiptsEverySegmentOfAMultiSegmentDelivery() {
        InboundAdmission admitted = service.submitInbound(TENANT, channel,
                event(1, "1700:90", "please reply"));
        String deliveryId = admitted.inputId() + ":reply";
        plannedDelivery(admitted.sessionId(), deliveryId, admitted.routeId(),
                "The build is green.", 3);

        ClaimResponse claimed = service.claimDeliveries(TENANT, channel, 16);
        assertThat(claimed.deliveries()).hasSize(1);
        assertThat(claimed.deliveries().getFirst().segments()).hasSize(3);
        // The claim plans every segment, not just the first unsent one.
        // 処理権取得時には、最初の未送信分だけでなく全セグメントを計画する。
        assertThat(segmentLedger.list(TENANT, channel, deliveryId))
                .extracting(SegmentLedger::segmentId)
                .containsExactly(deliveryId + ":0", deliveryId + ":1",
                        deliveryId + ":2");
        assertThat(segmentLedger.list(TENANT, channel, deliveryId))
                .extracting(SegmentLedger::ordinal)
                .containsExactly(0, 1, 2);

        // Each receipt lands on its own segment; the line stays partial
        // until the last segment is receipted.
        // 各受領記録は該当するセグメントに反映し、最後のセグメントの受領を確認するまで配送行は partial
        // を維持する。
        assertThat(service.receipt(TENANT, channel, deliveryId,
                new ReceiptRequest("accepted", 0, "<m0@example.com>", null))
                .state()).isEqualTo("partial");
        assertThat(service.receipt(TENANT, channel, deliveryId,
                new ReceiptRequest("accepted", 1, "<m1@example.com>", null))
                .state()).isEqualTo("partial");
        assertThat(segmentLedger.list(TENANT, channel, deliveryId))
                .extracting(SegmentLedger::providerReceipt)
                .containsExactly("<m0@example.com>", "<m1@example.com>", null);
        assertThat(service.receipt(TENANT, channel, deliveryId,
                new ReceiptRequest("accepted", 2, "<m2@example.com>", null))
                .state()).isEqualTo("delivered");
        assertThat(segmentLedger.list(TENANT, channel, deliveryId))
                .extracting(SegmentLedger::providerReceipt)
                .containsExactly("<m0@example.com>", "<m1@example.com>",
                        "<m2@example.com>");
        // The public read model exposes every segment with its own receipt.
        // 公開の読み取りモデルでは、各セグメントと、それぞれに対応する受領記録を確認できる。
        PublicChannelDelivery viewed = service.getDelivery(TENANT, ACTOR,
                channel, deliveryId);
        assertThat(viewed.segments())
                .extracting(PublicChannelDeliverySegment::segmentId)
                .containsExactly(deliveryId + ":0", deliveryId + ":1",
                        deliveryId + ":2");
        assertThat(viewed.segments())
                .extracting(PublicChannelDeliverySegment::providerReceipt)
                .containsExactly("<m0@example.com>", "<m1@example.com>",
                        "<m2@example.com>");
        assertThat(viewed.segments())
                .extracting(PublicChannelDeliverySegment::ordinal)
                .containsExactly(0, 1, 2);
        // The singular fields name the first segment of the array.
        // 単数形のフィールドは配列の先頭セグメントを表す。
        assertThat(viewed.segmentId())
                .isEqualTo(viewed.segments().getFirst().segmentId());
        assertThat(viewed.ordinal())
                .isEqualTo(viewed.segments().getFirst().ordinal());
        assertThat(service.listDeliveries(TENANT, ACTOR, channel, null, 10)
                .data().getFirst().segments()).hasSize(3);
        // The mirrored record body carries one provider id per ordinal, as
        // the adapter sent them, not a single constant on every segment.
        // 反映されたレコード本体には、アダプターが送ったとおりに各通し番号ごとのプロバイダー ID
        // を記録する。全セグメントに同じ定数を入れない。
        assertThat(recordSegmentReceipts(admitted.sessionId(), deliveryId))
                .containsExactly("<m0@example.com>", "<m1@example.com>",
                        "<m2@example.com>");
    }

    @Test
    void listDeliveriesScopesSegmentsToEachDelivery() {
        InboundAdmission first = service.submitInbound(TENANT, channel,
                event(1, "1700:95", "first"));
        InboundAdmission second = service.submitInbound(TENANT, channel,
                event(1, "1700:96", "second"));
        String firstId = first.inputId() + ":reply";
        String secondId = second.inputId() + ":reply";
        plannedDelivery(first.sessionId(), firstId, first.routeId(), "one", 2);
        plannedDelivery(second.sessionId(), secondId, second.routeId(), "two", 3);
        service.claimDeliveries(TENANT, channel, 16);
        service.receipt(TENANT, channel, firstId,
                new ReceiptRequest("accepted", 0, "<f0@example.com>", null));
        service.receipt(TENANT, channel, secondId,
                new ReceiptRequest("accepted", 0, "<s0@example.com>", null));

        List<PublicChannelDelivery> page = service.listDeliveries(TENANT,
                ACTOR, channel, null, 10).data();
        assertThat(page).hasSize(2);
        PublicChannelDelivery firstView = page.stream()
                .filter(d -> d.id().equals(firstId)).findFirst().orElseThrow();
        PublicChannelDelivery secondView = page.stream()
                .filter(d -> d.id().equals(secondId)).findFirst().orElseThrow();
        assertThat(firstView.segments())
                .extracting(PublicChannelDeliverySegment::segmentId)
                .containsExactly(firstId + ":0", firstId + ":1");
        assertThat(firstView.segments())
                .extracting(PublicChannelDeliverySegment::providerReceipt)
                .containsExactly("<f0@example.com>", null);
        assertThat(secondView.segments())
                .extracting(PublicChannelDeliverySegment::segmentId)
                .containsExactly(secondId + ":0", secondId + ":1",
                        secondId + ":2");
        assertThat(secondView.segments())
                .extracting(PublicChannelDeliverySegment::providerReceipt)
                .containsExactly("<s0@example.com>", null, null);
    }

    @Test
    void listDeliveriesReadsThePageSegmentsInOneCall() {
        InboundAdmission first = service.submitInbound(TENANT, channel,
                event(1, "1700:110", "first"));
        InboundAdmission second = service.submitInbound(TENANT, channel,
                event(1, "1700:111", "second"));
        String firstId = first.inputId() + ":reply";
        String secondId = second.inputId() + ":reply";
        plannedDelivery(first.sessionId(), firstId, first.routeId(), "one", 2);
        plannedDelivery(second.sessionId(), secondId, second.routeId(), "two", 3);
        service.claimDeliveries(TENANT, channel, 16);
        // A counting wrapper over the real ledger: the page read must batch the
        // segments in one listByDelivery call, never fall back to a per-row
        // list. Reverting listDeliveries to per-row reads reds this case.
        // 本物の台帳を呼び出し回数を数えるラッパーで囲む。ページ読み取りは 1 回の listByDelivery
        // で各セグメントをまとめて読み、行ごとの一覧取得には戻らない。listDeliveries を行ごとの読み取り
        // に戻すと失敗する。
        java.util.concurrent.atomic.AtomicInteger listCalls =
                new java.util.concurrent.atomic.AtomicInteger();
        java.util.concurrent.atomic.AtomicInteger batchCalls =
                new java.util.concurrent.atomic.AtomicInteger();
        ChannelSegmentRepository counting = new ChannelSegmentRepository() {
            @Override
            public void plan(String tenantId, String channelInstanceId,
                    String deliveryId, List<SegmentLedger> segments) {
                segmentLedger.plan(tenantId, channelInstanceId, deliveryId, segments);
            }

            @Override
            public boolean receipt(String tenantId, String channelInstanceId,
                    String deliveryId, int ordinal, String providerReceipt) {
                return segmentLedger.receipt(tenantId, channelInstanceId,
                        deliveryId, ordinal, providerReceipt);
            }

            @Override
            public List<SegmentLedger> list(String tenantId,
                    String channelInstanceId, String deliveryId) {
                listCalls.incrementAndGet();
                return segmentLedger.list(tenantId, channelInstanceId, deliveryId);
            }

            @Override
            public Map<String, List<SegmentLedger>> listByDelivery(String tenantId,
                    String channelInstanceId, List<String> deliveryIds) {
                batchCalls.incrementAndGet();
                return segmentLedger.listByDelivery(tenantId, channelInstanceId,
                        deliveryIds);
            }
        };
        ManagedChannelService countingService = new ManagedChannelService(
                instances, new JdbcChannelRouteRepository(jdbc),
                new JdbcChannelDeliveryRepository(jdbc), counting, sessions,
                workspaces, harness, mapper, Duration.ofMinutes(10), clock::get);
        assertThat(countingService.listDeliveries(TENANT, ACTOR, channel, null, 10)
                .data()).hasSize(2);
        assertThat(batchCalls.get()).isEqualTo(1);
        assertThat(listCalls.get()).isZero();
    }

    @Test
    void reconcileConvergesEverySegmentReceiptAfterALostAnswer() {
        InboundAdmission admitted = service.submitInbound(TENANT, channel,
                event(1, "1700:91", "please reply"));
        String deliveryId = admitted.inputId() + ":reply";
        plannedDelivery(admitted.sessionId(), deliveryId, admitted.routeId(),
                "The build is green.", 3);
        service.claimDeliveries(TENANT, channel, 16);
        // The Harness committed every segment receipt and the delivered
        // line, but the control plane died before mirroring them into the
        // segment ledger.
        // Harness は全セグメントの受領記録と delivered の行をコミットしたが、コントロールプレーンは
        // セグメント台帳への反映前に停止した。
        mirrorSegmentReceipts(admitted.sessionId(), deliveryId, 3);
        jdbc.update("UPDATE ma_session_record SET delivery_state='delivered'"
                        + " WHERE tenant_id=? AND session_id=? AND record_id=?",
                TENANT, admitted.sessionId(), deliveryId);
        assertThat(segmentLedger.list(TENANT, channel, deliveryId))
                .extracting(SegmentLedger::providerReceipt)
                .containsExactly(null, null, null);
        expire(deliveryId);
        service.reconcile();
        assertThat(segmentLedger.list(TENANT, channel, deliveryId))
                .extracting(SegmentLedger::providerReceipt)
                .containsExactly("<m0@example.com>", "<m1@example.com>",
                        "<m2@example.com>");
        assertThat(service.ledger(TENANT, channel, deliveryId)).get()
                .extracting(row -> row.state()).isEqualTo("delivered");
        // The delivery-level representative receipt is the last segment's,
        // not the first: a first-wins fold would persist m0 here.
        // 配送全体を代表する受領記録は最後のセグメントのものである。先頭を優先する集約なら、ここに m0
        // が保存されてしまう。
        assertThat(service.ledger(TENANT, channel, deliveryId)).get()
                .extracting(row -> row.providerReceipt())
                .isEqualTo("<m2@example.com>");
    }

    @Test
    void aResumedPartialDeliveryIsReclaimedNotRejected() {
        InboundAdmission admitted = service.submitInbound(TENANT, channel,
                event(1, "1700:99", "please reply"));
        String deliveryId = admitted.inputId() + ":reply";
        plannedDelivery(admitted.sessionId(), deliveryId, admitted.routeId(),
                "The build is green.", 3);
        service.claimDeliveries(TENANT, channel, 16);
        service.receipt(TENANT, channel, deliveryId,
                new ReceiptRequest("accepted", 0, "<m0@example.com>", null));
        // The committed record now holds segment 0's receipt, as the Session
        // store writes it with the partial revision.
        // セッションストアが partial のリビジョンとともに書く形式で、コミット済みレコードにセグメント 0
        // の受領記録が入った。
        mirrorSegmentReceipts(admitted.sessionId(), deliveryId, 1);
        // A reconnecting adapter polls again: the partial delivery must be
        // handed back, not rejected because its first unsent segment moved
        // past ordinal 0 while the delivery row still names ordinal 0.
        // 再接続したアダプターがもう一度ポーリングしたら、途中まで配送した項目を再び渡す必要がある。
        // 配送行がまだ通し番号 0 を指し、最初の未送信セグメントはすでに 0 より先でも、その理由で拒否して
        // はならない。
        ClaimResponse resumed = service.claimDeliveries(TENANT, channel, 16);
        assertThat(resumed.deliveries()).hasSize(1);
        assertThat(resumed.deliveries().getFirst().deliveryId())
                .isEqualTo(deliveryId);
        // The re-claim hands back only the segments still unsent; the
        // receipted ordinal 0 is never re-handled to the adapter.
        // 処理権の再取得では未送信のセグメントだけを返す。受領記録がある通し番号 0 を再びアダプターに
        // 渡すことはない。
        assertThat(resumed.deliveries().getFirst().segments())
                .extracting(ClaimedSegment::ordinal)
                .containsExactly(1, 2);
        assertThat(service.ledger(TENANT, channel, deliveryId)).get()
                .extracting(row -> row.segmentId()).isEqualTo(deliveryId + ":0");
    }

    @Test
    void reconcileRebuildsSegmentRowsThatWereNeverPlanned() {
        InboundAdmission admitted = service.submitInbound(TENANT, channel,
                event(1, "1700:94", "please reply"));
        String deliveryId = admitted.inputId() + ":reply";
        plannedDelivery(admitted.sessionId(), deliveryId, admitted.routeId(),
                "The build is green.", 3);
        service.claimDeliveries(TENANT, channel, 16);
        // The record carries receipts on the first two segments; the segment
        // rows the claim created are gone, as for a delivery claimed before
        // the segment ledger existed.
        // レコードは先頭 2 セグメントの受領記録を持つが、処理権取得で作られたセグメント行は存在しない。
        // セグメント台帳の導入前に取得した配送に相当する。
        mirrorSegmentReceipts(admitted.sessionId(), deliveryId, 2);
        jdbc.update("DELETE FROM ma_channel_segment WHERE tenant_id=?"
                        + " AND channel_id=?",
                TENANT, channel);
        assertThat(segmentLedger.list(TENANT, channel, deliveryId)).isEmpty();
        expire(deliveryId);
        service.reconcile();
        assertThat(segmentLedger.list(TENANT, channel, deliveryId))
                .extracting(SegmentLedger::segmentId)
                .containsExactly(deliveryId + ":0", deliveryId + ":1",
                        deliveryId + ":2");
        assertThat(segmentLedger.list(TENANT, channel, deliveryId))
                .extracting(SegmentLedger::providerReceipt)
                .containsExactly("<m0@example.com>", "<m1@example.com>", null);
    }

    @Test
    void reconcileSkipsTheRecordReadForAFullyReceiptedLedger() {
        InboundAdmission admitted = service.submitInbound(TENANT, channel,
                event(1, "1700:107", "please reply"));
        String deliveryId = admitted.inputId() + ":reply";
        plannedDelivery(admitted.sessionId(), deliveryId, admitted.routeId(),
                "The build is green.", 3);
        service.claimDeliveries(TENANT, channel, 16);
        service.receipt(TENANT, channel, deliveryId,
                new ReceiptRequest("accepted", 0, "<m0@example.com>", null));
        service.receipt(TENANT, channel, deliveryId,
                new ReceiptRequest("accepted", 1, "<m1@example.com>", null));
        service.receipt(TENANT, channel, deliveryId,
                new ReceiptRequest("accepted", 2, "<m2@example.com>", null));
        // The crash window: every segment receipt landed but the line's last
        // step to delivered failed, so the ledger lags at partial while every
        // segment holds a receipt. The sweep still selects a partial line.
        // Clear the delivery receipt too: transition writes it via
        // COALESCE(?, provider_receipt_json), so a preset value would survive
        // whatever the gate forwards and the assertion below would not pin the
        // gate's one durable write.
        // クラッシュ時の途中状態。全セグメントの受領記録が成立したが、配送行を delivered にする最後の
        // 段階だけ失敗し、台帳は partial のままである。走査は partial の行も取得する。配送全体の受領記録
        // も消去しておく。遷移では COALESCE(?, provider_receipt_json) で書くため、以前の値が残るとガード
        // が何を渡しても残り、下の検査がガードによる唯一の永続書き込みを検証できなくなる。
        jdbc.update("UPDATE ma_delivery SET transport_state = 'partial',"
                        + " provider_receipt_json = NULL"
                        + " WHERE tenant_id = ? AND delivery_id = ?",
                TENANT, deliveryId);
        assertThat(segmentLedger.list(TENANT, channel, deliveryId))
                .extracting(SegmentLedger::providerReceipt)
                .containsExactly("<m0@example.com>", "<m1@example.com>",
                        "<m2@example.com>");
        expire(deliveryId);
        // A plain store, not the autowired CGLIB proxy, so Mockito can spy it.
        // Mockito でスパイにできるよう、自動配線の CGLIB プロキシでなくストア自体を使う。
        JdbcChannelInstanceStore observing = org.mockito.Mockito.spy(
                new JdbcChannelInstanceStore(jdbc));
        ManagedChannelService observingService = new ManagedChannelService(
                observing, new JdbcChannelRouteRepository(jdbc),
                new JdbcChannelDeliveryRepository(jdbc), segmentLedger,
                sessions, workspaces, harness, mapper, Duration.ofMinutes(10),
                clock::get);
        observingService.reconcile();
        // The ledger already lists every segment with a receipt, so the
        // reconciler converges the lagging line from the ledger's own receipts
        // and never reads this delivery's record body. Removing the gate reds
        // here: the LONGTEXT read would run on every sweep. Scoped to this
        // session — the sweep also converges other tests' expired claims.
        // 台帳に全セグメントと各受領記録がそろっているため、照合処理はその情報だけで遅れている配送行を
        // 同期し、この配送のレコード本体は読まない。ガードを外すと毎回の走査が LONGTEXT を読み、
        // この検査が失敗する。他のテストが残した期限切れ処理権も走査されるので、検証はこのセッションに
        // 限る。
        org.mockito.Mockito.verify(observing, org.mockito.Mockito.never())
                .readResource(org.mockito.ArgumentMatchers.eq(TENANT),
                        org.mockito.ArgumentMatchers.eq(admitted.sessionId()),
                        org.mockito.ArgumentMatchers.anyString());
        assertThat(service.ledger(TENANT, channel, deliveryId)).get()
                .extracting(row -> row.state()).isEqualTo("delivered");
        assertThat(service.ledger(TENANT, channel, deliveryId)).get()
                .extracting(row -> row.providerReceipt())
                .isEqualTo("<m2@example.com>");
    }

    @Test
    void reconcileKeepsTheRecordReadWhenASegmentLacksAReceipt() {
        InboundAdmission admitted = service.submitInbound(TENANT, channel,
                event(1, "1700:108", "please reply"));
        String deliveryId = admitted.inputId() + ":reply";
        plannedDelivery(admitted.sessionId(), deliveryId, admitted.routeId(),
                "The build is green.", 3);
        service.claimDeliveries(TENANT, channel, 16);
        service.receipt(TENANT, channel, deliveryId,
                new ReceiptRequest("accepted", 0, "<m0@example.com>", null));
        // A null receipt on segment 1 means the record still has something to
        // converge, so the gate keeps the read.
        // セグメント 1 の受領記録が null なら、レコードから同期すべき内容がまだあり得るため、
        // ガードは読み取りを省略しない。
        mirrorSegmentReceipts(admitted.sessionId(), deliveryId, 1);
        expire(deliveryId);
        JdbcChannelInstanceStore observing = org.mockito.Mockito.spy(
                new JdbcChannelInstanceStore(jdbc));
        ManagedChannelService observingService = new ManagedChannelService(
                observing, new JdbcChannelRouteRepository(jdbc),
                new JdbcChannelDeliveryRepository(jdbc), segmentLedger,
                sessions, workspaces, harness, mapper, Duration.ofMinutes(10),
                clock::get);
        observingService.reconcile();
        org.mockito.Mockito.verify(observing, org.mockito.Mockito.atLeastOnce())
                .readResource(org.mockito.ArgumentMatchers.eq(TENANT),
                        org.mockito.ArgumentMatchers.eq(admitted.sessionId()),
                        org.mockito.ArgumentMatchers.anyString());
    }

    @Test
    void reconcileHealsATruncatedReceiptedPrefixInsteadOfClosingIt() {
        InboundAdmission admitted = service.submitInbound(TENANT, channel,
                event(1, "1700:114", "please reply"));
        String deliveryId = admitted.inputId() + ":reply";
        plannedDelivery(admitted.sessionId(), deliveryId, admitted.routeId(),
                "The build is green.", 3);
        service.claimDeliveries(TENANT, channel, 16);
        service.receipt(TENANT, channel, deliveryId,
                new ReceiptRequest("accepted", 0, "<m0@example.com>", null));
        service.receipt(TENANT, channel, deliveryId,
                new ReceiptRequest("accepted", 1, "<m1@example.com>", null));
        // An interrupted plan write left a receipted PREFIX: the tail row is
        // gone while the record is still partial. The ledger's row set alone
        // is not proof of completeness (R5-1).
        // 計画の書き込みが中断し、先頭の受領済み部分だけが残った。末尾の行はなく、レコードは partial
        // のままである。台帳に現在ある行だけでは全件がそろっていることを証明できない（R5-1）。
        jdbc.update("DELETE FROM ma_channel_segment WHERE tenant_id = ?"
                        + " AND channel_id = ? AND segment_ordinal = 2",
                TENANT, channel);
        assertThat(segmentLedger.list(TENANT, channel, deliveryId)).hasSize(2);
        expire(deliveryId);
        JdbcChannelInstanceStore observing = org.mockito.Mockito.spy(
                new JdbcChannelInstanceStore(jdbc));
        ManagedChannelService observingService = new ManagedChannelService(
                observing, new JdbcChannelRouteRepository(jdbc),
                new JdbcChannelDeliveryRepository(jdbc), segmentLedger,
                sessions, workspaces, harness, mapper, Duration.ofMinutes(10),
                clock::get);
        observingService.reconcile();
        // The ledger holds only a prefix of the immutable 3-segment plan, so
        // the gate keeps the read and planSegments re-creates the missing row.
        // Removing the gate's completeness check reds here: the prefix would
        // close delivered with 2 rows.
        // 台帳にあるのは不変の 3 セグメント計画の先頭部分だけなので、ガードは読み取りを行い、
        // planSegments が欠けた行を作り直す。完全性の検査を削ると先頭 2 行だけで delivered として閉じる
        // ため、ここで失敗する。
        org.mockito.Mockito.verify(observing, org.mockito.Mockito.atLeastOnce())
                .readResource(org.mockito.ArgumentMatchers.eq(TENANT),
                        org.mockito.ArgumentMatchers.eq(admitted.sessionId()),
                        org.mockito.ArgumentMatchers.anyString());
        assertThat(segmentLedger.list(TENANT, channel, deliveryId))
                .extracting(SegmentLedger::segmentId)
                .containsExactly(deliveryId + ":0", deliveryId + ":1",
                        deliveryId + ":2");
        assertThat(service.ledger(TENANT, channel, deliveryId)).get()
                .extracting(row -> row.state()).isEqualTo("partial");
    }

    @Test
    void reconcileHealsATruncatedPrefixEvenUnderADeliveredRecord() {
        InboundAdmission admitted = service.submitInbound(TENANT, channel,
                event(1, "1700:115", "please reply"));
        String deliveryId = admitted.inputId() + ":reply";
        plannedDelivery(admitted.sessionId(), deliveryId, admitted.routeId(),
                "The build is green.", 3);
        service.claimDeliveries(TENANT, channel, 16);
        service.receipt(TENANT, channel, deliveryId,
                new ReceiptRequest("accepted", 0, "<m0@example.com>", null));
        service.receipt(TENANT, channel, deliveryId,
                new ReceiptRequest("accepted", 1, "<m1@example.com>", null));
        service.receipt(TENANT, channel, deliveryId,
                new ReceiptRequest("accepted", 2, "<m2@example.com>", null));
        // The record already says delivered, but an interrupted plan left only
        // a receipted prefix in the ledger and the line lags. The rows the
        // ledger happens to hold are not proof the plan is whole (R5-1).
        // レコードはすでに delivered だが、計画の中断で台帳には受領済みの先頭部分しかなく、配送行の状態
        // も遅れている。台帳にたまたま存在する行は計画全体がそろった証拠にはならない（R5-1）。
        jdbc.update("UPDATE ma_delivery SET transport_state = 'partial',"
                        + " provider_receipt_json = NULL"
                        + " WHERE tenant_id = ? AND delivery_id = ?",
                TENANT, deliveryId);
        jdbc.update("DELETE FROM ma_channel_segment WHERE tenant_id = ?"
                        + " AND channel_id = ? AND segment_ordinal = 2",
                TENANT, channel);
        assertThat(segmentLedger.list(TENANT, channel, deliveryId)).hasSize(2);
        expire(deliveryId);
        JdbcChannelInstanceStore observing = org.mockito.Mockito.spy(
                new JdbcChannelInstanceStore(jdbc));
        ManagedChannelService observingService = new ManagedChannelService(
                observing, new JdbcChannelRouteRepository(jdbc),
                new JdbcChannelDeliveryRepository(jdbc), segmentLedger,
                sessions, workspaces, harness, mapper, Duration.ofMinutes(10),
                clock::get);
        observingService.reconcile();
        // The short ledger keeps the read; planSegments re-creates the tail and
        // the line closes on the plan's last receipt, not the prefix's.
        // Removing the gate's completeness check reds here: the prefix would
        // close delivered with 2 rows and <m1@example.com>, read never run.
        // 台帳が不完全なら読み取りを行い、planSegments が末尾を作り直す。配送行は先頭部分の最後でなく、
        // 計画全体の最後の受領記録で閉じる。完全性の検査を削れば読み取りが起きず、2 行と m1@example.com
        // に対応する受領記録だけで delivered として閉じ、この検査が失敗する。
        org.mockito.Mockito.verify(observing, org.mockito.Mockito.atLeastOnce())
                .readResource(org.mockito.ArgumentMatchers.eq(TENANT),
                        org.mockito.ArgumentMatchers.eq(admitted.sessionId()),
                        org.mockito.ArgumentMatchers.anyString());
        assertThat(segmentLedger.list(TENANT, channel, deliveryId))
                .extracting(SegmentLedger::segmentId)
                .containsExactly(deliveryId + ":0", deliveryId + ":1",
                        deliveryId + ":2");
        assertThat(service.ledger(TENANT, channel, deliveryId)).get()
                .extracting(row -> row.state()).isEqualTo("delivered");
        assertThat(service.ledger(TENANT, channel, deliveryId)).get()
                .extracting(row -> row.providerReceipt())
                .isEqualTo("<m2@example.com>");
    }

    @Test
    void aTerminalReceiptOnAPreLedgerClaimReplansTheSegmentRows() {
        InboundAdmission admitted = service.submitInbound(TENANT, channel,
                event(1, "1700:101", "please reply"));
        String deliveryId = admitted.inputId() + ":reply";
        plannedDelivery(admitted.sessionId(), deliveryId, admitted.routeId(),
                "The build is green.", 3);
        service.claimDeliveries(TENANT, channel, 16);
        // A delivery claimed before the segment ledger existed: its segment
        // rows are absent when the receipts arrive.
        // セグメント台帳導入前に処理権を取得した配送。受領記録が届いた時点でセグメント行が存在しない。
        jdbc.update("DELETE FROM ma_channel_segment WHERE tenant_id=?"
                        + " AND channel_id=?",
                TENANT, channel);
        assertThat(segmentLedger.list(TENANT, channel, deliveryId)).isEmpty();
        service.receipt(TENANT, channel, deliveryId,
                new ReceiptRequest("accepted", 0, "<m0@example.com>", null));
        service.receipt(TENANT, channel, deliveryId,
                new ReceiptRequest("accepted", 1, "<m1@example.com>", null));
        assertThat(service.receipt(TENANT, channel, deliveryId,
                new ReceiptRequest("accepted", 2, "<m2@example.com>", null))
                .state()).isEqualTo("delivered");
        // The receipts are durable on the re-planned rows even though the
        // delivery reached a terminal state the reconciler will not revisit.
        // 配送は終端となり照合処理が再訪しないが、再計画した行に受領記録が永続化されている。
        assertThat(segmentLedger.list(TENANT, channel, deliveryId))
                .extracting(SegmentLedger::providerReceipt)
                .containsExactly("<m0@example.com>", "<m1@example.com>",
                        "<m2@example.com>");
    }

    @Test
    void aCompleteReceiptedLedgerKeepsTheReadForATerminalRecordRefusal() {
        InboundAdmission admitted = service.submitInbound(TENANT, channel,
                event(1, "1700:118", "please reply"));
        String deliveryId = admitted.inputId() + ":reply";
        plannedDelivery(admitted.sessionId(), deliveryId, admitted.routeId(),
                "The build is green.", 3);
        service.claimDeliveries(TENANT, channel, 16);
        service.receipt(TENANT, channel, deliveryId,
                new ReceiptRequest("accepted", 0, "<m0@example.com>", null));
        service.receipt(TENANT, channel, deliveryId,
                new ReceiptRequest("accepted", 1, "<m1@example.com>", null));
        service.receipt(TENANT, channel, deliveryId,
                new ReceiptRequest("accepted", 2, "<m2@example.com>", null));
        // The crash window with a terminal refusal: every segment receipt
        // landed and the ledger lags at partial, but the record's own settle
        // committed rejected. The record stays the authority.
        // 終端の拒否を伴うクラッシュ時の状態。全セグメントの受領記録は成立し、台帳は partial
        // のままだが、レコード自体は rejected で確定している。正本は引き続きレコードである。
        jdbc.update("UPDATE ma_delivery SET transport_state = 'partial',"
                        + " provider_receipt_json = NULL"
                        + " WHERE tenant_id = ? AND delivery_id = ?",
                TENANT, deliveryId);
        jdbc.update("UPDATE ma_session_record SET delivery_state = 'rejected'"
                        + " WHERE tenant_id = ? AND session_id = ? AND record_id = ?",
                TENANT, admitted.sessionId(), deliveryId);
        expire(deliveryId);
        JdbcChannelInstanceStore observing = org.mockito.Mockito.spy(
                new JdbcChannelInstanceStore(jdbc));
        ManagedChannelService observingService = new ManagedChannelService(
                observing, new JdbcChannelRouteRepository(jdbc),
                new JdbcChannelDeliveryRepository(jdbc), segmentLedger,
                sessions, workspaces, harness, mapper, Duration.ofMinutes(10),
                clock::get);
        observingService.reconcile();
        // A complete receipted ledger does not outrank a terminal refusal: the
        // record read runs and the ledger mirrors rejected, not delivered.
        // 台帳の受領記録がすべてそろっても、終端の拒否より優先することはない。レコード本体を読み、
        // 台帳も delivered でなく rejected に合わせる。
        org.mockito.Mockito.verify(observing, org.mockito.Mockito.atLeastOnce())
                .readResource(org.mockito.ArgumentMatchers.eq(TENANT),
                        org.mockito.ArgumentMatchers.eq(admitted.sessionId()),
                        org.mockito.ArgumentMatchers.anyString());
        assertThat(service.ledger(TENANT, channel, deliveryId)).get()
                .extracting(row -> row.state()).isEqualTo("rejected");
        assertThat(segmentLedger.list(TENANT, channel, deliveryId))
                .extracting(SegmentLedger::providerReceipt)
                .containsExactly("<m0@example.com>", "<m1@example.com>",
                        "<m2@example.com>");
    }

    @Test
    void aConflictingPendingRecordIsNotPlannedByTheClaimSweep() {
        InboundAdmission admitted = service.submitInbound(TENANT, channel,
                event(1, "1700:102", "please reply"));
        String deliveryId = admitted.inputId() + ":reply";
        // A pending record whose first segment is deliveryId:0, but a stored
        // delivery row already names a different first segment.
        // pending のレコードが最初のセグメントを deliveryId:0 としている一方、保存済み配送行は別の先頭
        // セグメントを示している。
        plannedDelivery(admitted.sessionId(), deliveryId, admitted.routeId(),
                "The build is green.", 2);
        new JdbcChannelDeliveryRepository(jdbc).findOrCreate(
                new ChannelDeliveryRepository.ChannelDelivery(TENANT, channel,
                        deliveryId, "other:0", 0, "planned", null, 0, 0, 1));
        segmentLedger.plan(TENANT, channel, deliveryId,
                List.of(new SegmentLedger("other:0", 0, null)));
        // The claim sweep must refuse the conflicting record before planning,
        // so no orphan segment rows persist under the key.
        // 処理権の走査は計画前に競合するレコードを拒否し、そのキーの下に孤立したセグメント行を残しては
        // ならない。
        ClaimResponse claimed = service.claimDeliveries(TENANT, channel, 16);
        assertThat(claimed.deliveries()).isEmpty();
        assertThat(segmentLedger.list(TENANT, channel, deliveryId))
                .extracting(SegmentLedger::segmentId)
                .containsExactly("other:0");
        // The refusal must be durable: the first-segment pre-check settles the
        // record out of the pending set, so a later sweep does not re-import it
        // (verify-pr F1). Removing the pre-check's settle call reds here.
        // 拒否を永続化する必要がある。先頭セグメントの事前検査でレコードを確定して pending 集合から除外
        // し、後の走査で取り込み直さない（verify-pr F1）。この確定呼び出しを削ればテストが失敗する。
        assertThat(jdbc.queryForObject("SELECT delivery_state FROM ma_session_record"
                        + " WHERE tenant_id = ? AND session_id = ? AND record_id = ?",
                String.class, TENANT, admitted.sessionId(), deliveryId))
                .isEqualTo("cancelled");
    }

    @Test
    void aConflictingPartialRecordIsSettledUnknownNotCancelled() {
        InboundAdmission admitted = service.submitInbound(TENANT, channel,
                event(1, "1700:116", "please reply"));
        String deliveryId = admitted.inputId() + ":reply";
        plannedDelivery(admitted.sessionId(), deliveryId, admitted.routeId(),
                "The build is green.", 2);
        // The record is partial (segment 0 receipted) while a stored delivery
        // row names a different first segment, so the claim sweep's pre-check
        // refuses it. The partial arm must settle unknown, not cancel.
        // セグメント 0 の受領が済んでレコードは partial だが、保存済みの配送行は異なる先頭セグメントを
        // 示すため、処理権走査の事前検査で拒否する。partial の場合はキャンセルせず unknown で確定する
        // 必要がある。
        mirrorSegmentReceipts(admitted.sessionId(), deliveryId, 1);
        jdbc.update("UPDATE ma_session_record SET delivery_state = 'partial'"
                        + " WHERE tenant_id = ? AND session_id = ? AND record_id = ?",
                TENANT, admitted.sessionId(), deliveryId);
        new JdbcChannelDeliveryRepository(jdbc).findOrCreate(
                new ChannelDeliveryRepository.ChannelDelivery(TENANT, channel,
                        deliveryId, "other:0", 0, "planned", null, 0, 0, 2));
        segmentLedger.plan(TENANT, channel, deliveryId,
                List.of(new SegmentLedger("other:0", 0, null)));
        service.claimDeliveries(TENANT, channel, 16);
        // partial -> unknown is the admitted step; partial -> cancelled is not
        // in the delivery table. Collapsing the partial arm to cancel_delivery
        // reds here (verify-pr F4).
        // 配送の遷移表は partial から unknown を認め、partial から cancelled は認めない。partial
        // の分岐まで cancel_delivery にまとめると失敗する（verify-pr F4）。
        assertThat(jdbc.queryForObject("SELECT delivery_state FROM ma_session_record"
                        + " WHERE tenant_id = ? AND session_id = ? AND record_id = ?",
                String.class, TENANT, admitted.sessionId(), deliveryId))
                .isEqualTo("unknown");
    }

    @Test
    void aFailedLastSegmentReceiptKeepsTheDeliveryRecoverable() {
        InboundAdmission admitted = service.submitInbound(TENANT, channel,
                event(1, "1700:93", "please reply"));
        String deliveryId = admitted.inputId() + ":reply";
        plannedDelivery(admitted.sessionId(), deliveryId, admitted.routeId(),
                "The build is green.", 3);
        FailingSegments failing = new FailingSegments(segmentLedger);
        ManagedChannelService failingService = new ManagedChannelService(
                instances, new JdbcChannelRouteRepository(jdbc),
                new JdbcChannelDeliveryRepository(jdbc), failing, sessions,
                workspaces, harness, mapper, Duration.ofMinutes(10), clock::get);
        failingService.claimDeliveries(TENANT, channel, 16);
        failingService.receipt(TENANT, channel, deliveryId,
                new ReceiptRequest("accepted", 0, "<m0@example.com>", null));
        failingService.receipt(TENANT, channel, deliveryId,
                new ReceiptRequest("accepted", 1, "<m1@example.com>", null));
        // The last receipt's record commit lands, but its ledger write fails
        // before the delivery line can move.
        // 最後の受領記録はレコードにコミットされたが、配送行を進める前に台帳への書き込みが失敗した。
        failing.failNextReceipt = true;
        assertThatThrownBy(() -> failingService.receipt(TENANT, channel,
                deliveryId, new ReceiptRequest("accepted", 2,
                        "<m2@example.com>", null)))
                .isInstanceOf(IllegalStateException.class);
        // The delivery must not reach a terminal state: the reconciler skips
        // terminal deliveries, so closing the line here would strand the
        // missing receipt beyond every recovery entry.
        // 配送をまだ終端にしてはならない。照合処理は終端の配送を読み飛ばすため、ここで閉じると欠けた受領
        // 記録はどの復旧経路からも取得できなくなる。
        assertThat(service.ledger(TENANT, channel, deliveryId)).get()
                .extracting(row -> row.state()).isEqualTo("partial");
        assertThat(segmentLedger.list(TENANT, channel, deliveryId))
                .extracting(SegmentLedger::providerReceipt)
                .containsExactly("<m0@example.com>", "<m1@example.com>", null);
        // The reconciler still reaches the open delivery and converges the
        // missing receipt from the committed record.
        // 照合処理は未完了の配送に到達し、欠けた受領記録をコミット済みレコードから復元できる。
        mirrorSegmentReceipts(admitted.sessionId(), deliveryId, 3);
        expire(deliveryId);
        failingService.reconcile();
        assertThat(service.ledger(TENANT, channel, deliveryId)).get()
                .extracting(row -> row.state()).isEqualTo("delivered");
        assertThat(segmentLedger.list(TENANT, channel, deliveryId))
                .extracting(SegmentLedger::providerReceipt)
                .containsExactly("<m0@example.com>", "<m1@example.com>",
                        "<m2@example.com>");
    }

    @Test
    void resendPlansEveryCarriedSegmentOfAMultiSegmentDelivery() {
        InboundAdmission admitted = service.submitInbound(TENANT, channel,
                event(1, "1700:92", "please reply"));
        String deliveryId = admitted.inputId() + ":reply";
        plannedDelivery(admitted.sessionId(), deliveryId, admitted.routeId(),
                "The build is green.", 3);
        service.claimDeliveries(TENANT, channel, 16);
        // The adapter died after sending: the lease settles the delivery
        // unknown without a single segment receipt.
        // 送信後にアダプターが停止したため、セグメントの受領記録が 1 件もないまま、リースに基づいて配送
        // を unknown で確定する。
        expire(deliveryId);
        service.reconcile();
        assertThat(service.ledger(TENANT, channel, deliveryId)).get()
                .extracting(row -> row.state()).isEqualTo("unknown");

        ResendResponse resent = service.resend(TENANT, channel, deliveryId);
        assertThat(resent.possibleDuplicate()).isTrue();
        // The new chain carries every proven-unsent segment, none receipted,
        // keeping each carried segmentId (not a resentId-derived one).
        // 新しい配送列には未送信と確認できた全セグメントが含まれ、いずれにも受領記録はない。
        // 各 segmentId は元の値を維持し、resentId から作り直さない。
        assertThat(segmentLedger.list(TENANT, channel, resent.deliveryId()))
                .extracting(SegmentLedger::segmentId)
                .containsExactly(deliveryId + ":0", deliveryId + ":1",
                        deliveryId + ":2");
        assertThat(segmentLedger.list(TENANT, channel, resent.deliveryId()))
                .extracting(SegmentLedger::ordinal)
                .containsExactly(0, 1, 2);
        assertThat(segmentLedger.list(TENANT, channel, resent.deliveryId()))
                .extracting(SegmentLedger::providerReceipt)
                .containsExactly(null, null, null);
        // The persisted plan size is the gate's completeness proof, so the
        // resend path must write the carried count, not zero or the original
        // chain's length.
        // 永続化する計画件数はガードが完全性を判断する根拠なので、再送時は 0 や元の配送列の全長では
        // なく、引き継ぐ件数を書く必要がある。
        assertThat(service.ledger(TENANT, channel, resent.deliveryId())).get()
                .extracting(row -> row.segmentCount()).isEqualTo(3);
        // A replayed resend under the same id matches the stored row and
        // converges rather than conflicting or appending.
        // 同じ ID で再送をやり直すと保存済みの行に一致し、競合や追加書き込みをせず同じ状態に収束する。
        ResendResponse replayed = service.resend(TENANT, channel, deliveryId);
        assertThat(replayed.deliveryId()).isEqualTo(resent.deliveryId());
        assertThat(segmentLedger.list(TENANT, channel, resent.deliveryId()))
                .extracting(SegmentLedger::ordinal)
                .containsExactly(0, 1, 2);
    }

    @Test
    void aResendAfterAPartialReceiptCarriesOnlyTheUnsentSegments() {
        InboundAdmission admitted = service.submitInbound(TENANT, channel,
                event(1, "1700:103", "please reply"));
        String deliveryId = admitted.inputId() + ":reply";
        plannedDelivery(admitted.sessionId(), deliveryId, admitted.routeId(),
                "The build is green.", 3);
        service.claimDeliveries(TENANT, channel, 16);
        service.receipt(TENANT, channel, deliveryId,
                new ReceiptRequest("accepted", 0, "<m0@example.com>", null));
        // The partial revision mirrors the committed receipt into the record
        // body — the data the reconciler rebuilds ledger receipts from. The
        // record body is the only evidence here: deleting the projection's
        // partial arm reds this assertion.
        // partial のリビジョンでは、コミットした受領記録を本体にも反映する。照合処理はこのデータで台帳の
        // 受領記録を再構築する。ここでの唯一の証拠はレコード本体であり、投影の partial 分岐を削るとこの
        // 検査が失敗する。
        assertThat(recordSegmentReceipts(admitted.sessionId(), deliveryId))
                .containsExactly("<m0@example.com>", null, null);
        // The adapter died mid-send and reports the rest unknown; the partial
        // delivery settles unknown.
        // 送信中にアダプターが停止して残りを unknown と報告すると、部分配送も unknown で確定する。
        service.receipt(TENANT, channel, deliveryId,
                new ReceiptRequest("unknown", null, null, null));
        assertThat(service.ledger(TENANT, channel, deliveryId)).get()
                .extracting(row -> row.state()).isEqualTo("unknown");

        ResendResponse resent = service.resend(TENANT, channel, deliveryId);
        // Only the proven-unsent segments 1 and 2 are carried, keeping their
        // original ids and renumbered densely from 0.
        // 未送信と確認できたセグメント 1、2 だけを引き継ぐ。元の ID を保持しつつ、通し番号は 0
        // から隙間なく付け直す。
        assertThat(segmentLedger.list(TENANT, channel, resent.deliveryId()))
                .extracting(SegmentLedger::segmentId)
                .containsExactly(deliveryId + ":1", deliveryId + ":2");
        assertThat(segmentLedger.list(TENANT, channel, resent.deliveryId()))
                .extracting(SegmentLedger::ordinal)
                .containsExactly(0, 1);
        assertThat(segmentLedger.list(TENANT, channel, resent.deliveryId()))
                .extracting(SegmentLedger::providerReceipt)
                .containsExactly(null, null);
        assertThat(service.ledger(TENANT, channel, resent.deliveryId())).get()
                .extracting(row -> row.segmentCount()).isEqualTo(2);
        // The resent chain's settle threshold is the carried count, not the
        // original chain's length: receipting both carried segments steps
        // partial then delivered. A threshold reading the original chain's
        // length would leave the last answer partial and strand the chain.
        // 再送の配送列が確定する基準は元の全長でなく、引き継いだ件数である。2 セグメントの受領により
        // partial、delivered の順に進む。元の全長を使えば最後の応答が partial のままとなり、配送列を完了
        // できない。
        assertThat(service.receipt(TENANT, channel, resent.deliveryId(),
                new ReceiptRequest("accepted", 0, "<m1@example.com>", null))
                .state()).isEqualTo("partial");
        assertThat(service.receipt(TENANT, channel, resent.deliveryId(),
                new ReceiptRequest("accepted", 1, "<m2@example.com>", null))
                .state()).isEqualTo("delivered");
    }

    @Test
    void aReclaimFiltersOnTheCommittedRecordNotTheReceiptLog() {
        InboundAdmission admitted = service.submitInbound(TENANT, channel,
                event(1, "1700:104", "please reply"));
        String deliveryId = admitted.inputId() + ":reply";
        plannedDelivery(admitted.sessionId(), deliveryId, admitted.routeId(),
                "The build is green.", 3);
        service.claimDeliveries(TENANT, channel, 16);
        service.receipt(TENANT, channel, deliveryId,
                new ReceiptRequest("accepted", 0, "<m0@example.com>", null));
        // Segment 1's receipt commits to the record while its answer is lost:
        // only the mirror sees it, never the double's receipt-call log.
        // セグメント 1 の受領記録はレコードにコミットされたが応答を失った。これを確認できるのは反映側
        // だけで、テスト用代替実装の呼び出しログには現れない。
        mirrorSegmentReceipts(admitted.sessionId(), deliveryId, 2);
        ClaimResponse resumed = service.claimDeliveries(TENANT, channel, 16);
        assertThat(resumed.deliveries()).hasSize(1);
        // The re-claim filters on the committed record, so both receipted
        // ordinals (0 and 1) are withheld — not just the one the double logged.
        // 処理権の再取得はコミット済みレコードで絞るので、代替実装がログに残したものだけでなく、
        // 受領済みの通し番号 0 と 1 をどちらも除外する。
        assertThat(resumed.deliveries().getFirst().segments())
                .extracting(ClaimedSegment::ordinal)
                .containsExactly(2);
    }

    @Test
    void theSettleThresholdCountsMirrorCommittedReceipts() {
        InboundAdmission admitted = service.submitInbound(TENANT, channel,
                event(1, "1700:109", "please reply"));
        String deliveryId = admitted.inputId() + ":reply";
        plannedDelivery(admitted.sessionId(), deliveryId, admitted.routeId(),
                "The build is green.", 3);
        service.claimDeliveries(TENANT, channel, 16);
        // Two receipts commit to the record while their answers are lost: only
        // the mirror sees them, never a segment_receipt call.
        // 2 つの受領記録がレコードにコミットされ、両方の応答を失った。これらを確認できるのは反映側だけ
        // で、segment_receipt の呼び出しには現れない。
        mirrorSegmentReceipts(admitted.sessionId(), deliveryId, 2);
        // The third receipt arrives through the service. The threshold counts
        // the two mirror-committed receipts plus this one and answers
        // delivered; a threshold reading the receipt-call log would only see
        // ordinal 2 and answer partial, stranding a fully-receipted line.
        // 3 件目はサービス経由で届く。確定判定は、反映側でコミット済みの 2 件とこの 1 件を合わせ、
        // delivered を返す。呼び出しログを基準にすると通し番号 2 しか数えられず、すべて受領済みでも
        // partial のまま残ってしまう。
        assertThat(service.receipt(TENANT, channel, deliveryId,
                new ReceiptRequest("accepted", 2, "<m2@example.com>", null))
                .state()).isEqualTo("delivered");
    }

    @Test
    void aResentChainIsClaimableWithItsCarriedSegmentIds() {
        InboundAdmission admitted = service.submitInbound(TENANT, channel,
                event(1, "1700:105", "please reply"));
        String deliveryId = admitted.inputId() + ":reply";
        plannedDelivery(admitted.sessionId(), deliveryId, admitted.routeId(),
                "The build is green.", 3);
        service.claimDeliveries(TENANT, channel, 16);
        service.receipt(TENANT, channel, deliveryId,
                new ReceiptRequest("accepted", 0, "<m0@example.com>", null));
        service.receipt(TENANT, channel, deliveryId,
                new ReceiptRequest("unknown", null, null, null));
        ResendResponse resent = service.resend(TENANT, channel, deliveryId);
        // The resent chain's record is committed, so the sweep hands it back,
        // and the claim reports the carried segmentIds — not resentId-derived.
        // 再送の配送列のレコードがコミット済みなので、走査で再び渡せる。処理権の応答には、resentId
        // から導出した ID でなく引き継いだ segmentId が入る。
        ClaimResponse claimed = service.claimDeliveries(TENANT, channel, 16);
        assertThat(claimed.deliveries()).hasSize(1);
        assertThat(claimed.deliveries().getFirst().deliveryId())
                .isEqualTo(resent.deliveryId());
        assertThat(claimed.deliveries().getFirst().segments())
                .extracting(ClaimedSegment::segmentId)
                .containsExactly(deliveryId + ":1", deliveryId + ":2");
    }

    @Test
    void aResendOfAFullyReceiptedChainIsRefused() {
        InboundAdmission admitted = service.submitInbound(TENANT, channel,
                event(1, "1700:106", "please reply"));
        String deliveryId = admitted.inputId() + ":reply";
        plannedDelivery(admitted.sessionId(), deliveryId, admitted.routeId(),
                "The build is green.", 3);
        service.claimDeliveries(TENANT, channel, 16);
        service.receipt(TENANT, channel, deliveryId,
                new ReceiptRequest("accepted", 0, "<m0@example.com>", null));
        service.receipt(TENANT, channel, deliveryId,
                new ReceiptRequest("accepted", 1, "<m1@example.com>", null));
        service.receipt(TENANT, channel, deliveryId,
                new ReceiptRequest("accepted", 2, "<m2@example.com>", null));
        assertThat(service.ledger(TENANT, channel, deliveryId)).get()
                .extracting(row -> row.state()).isEqualTo("delivered");
        // Nothing is unsent, so the funnel refuses the resend as a
        // deterministic 409 conflict — not a retryable 5xx an adapter would
        // retry forever — and the service translates it instead of
        // dereferencing an empty list.
        // 未送信分がないため、共通処理は確定的な 409 競合として再送を拒否する。アダプターが永久に再試行
        // する 5xx にはしない。サービスは空リストの参照に進まず、この拒否を変換する。
        assertThatThrownBy(() -> service.resend(TENANT, channel, deliveryId))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode())
                            .isEqualTo("channel_operation_conflict");
                });
        assertThat(segmentLedger.list(TENANT, channel, deliveryId + ":r1"))
                .isEmpty();
    }

    @Test
    void aResendAgainstAMatchingIdButDifferentOrdinalIsRejected() {
        InboundAdmission admitted = service.submitInbound(TENANT, channel,
                event(1, "1700:100", "please reply"));
        String deliveryId = admitted.inputId() + ":reply";
        plannedDelivery(admitted.sessionId(), deliveryId, admitted.routeId(),
                "The build is green.", 2);
        service.claimDeliveries(TENANT, channel, 16);
        // The stored row keeps the carried first segment's id but a different
        // ordinal: the ordinal clause of the identity guard must reject it.
        // 保存済みの行は引き継いだ先頭セグメントと同じ ID だが、通し番号が異なる。同一性ガードの通し番号
        // 条件が拒否する必要がある。
        String resentId = deliveryId + ":r1";
        new JdbcChannelDeliveryRepository(jdbc).findOrCreate(
                new ChannelDeliveryRepository.ChannelDelivery(TENANT, channel,
                        resentId, deliveryId + ":0", 5, "planned", null, 0, 0, 1));
        ch.qos.logback.classic.Logger serviceLog =
                (ch.qos.logback.classic.Logger) org.slf4j.LoggerFactory
                        .getLogger(ManagedChannelService.class);
        ch.qos.logback.core.read.ListAppender<ch.qos.logback.classic.spi.ILoggingEvent>
                logged = new ch.qos.logback.core.read.ListAppender<>();
        logged.start();
        serviceLog.addAppender(logged);
        try {
            assertThatThrownBy(() -> service.resend(TENANT, channel, deliveryId))
                    .isInstanceOf(ManagedAgentException.class)
                    .satisfies(e -> {
                        assertThat(((ManagedAgentException) e).getStatus()).isEqualTo(409);
                        assertThat(((ManagedAgentException) e).getCode())
                                .isEqualTo("channel_delivery_conflict");
                    });
        } finally {
            serviceLog.detachAppender(logged);
            logged.stop();
        }
        // The guard must reject on the ordinal before planning: findOrCreate
        // would also reject, but only after orphan segment rows were written.
        // ガードでは計画前に通し番号の不一致を検出して拒否する必要がある。findOrCreate も拒否できるが、
        // その段階では孤立したセグメント行がすでに書き込まれてしまう。
        assertThat(segmentLedger.list(TENANT, channel, resentId)).isEmpty();
        // No claim row may survive the refusal either: the reconciler converges
        // from claim rows without consulting this guard, so a stray claim would
        // import the refused chain on the next sweep.
        // 拒否後に処理権の行も残してはならない。照合処理はこのガードを使わず処理権の行から状態を合わせる
        // ため、残すと次の走査で拒否した配送列を取り込んでしまう。
        assertThat(instances.findClaim(TENANT, channel, resentId)).isEmpty();
        // An ordinal-only divergence keeps the segment ids identical, so the
        // conflict WARN must carry both ordinals to say what diverged, and name
        // the old chain as delivery= and the new one as resent=.
        // 通し番号だけが異なる場合、セグメント ID は同じである。競合の WARN には両方の通し番号を記録し、
        // 何が異なるか分かるようにする。旧配送列は delivery=、新配送列は resent= と記す。
        assertThat(logged.list).anySatisfy(event -> {
            assertThat(event.getLevel())
                    .isEqualTo(ch.qos.logback.classic.Level.WARN);
            assertThat(event.getFormattedMessage())
                    .contains("channel resend identity conflict")
                    .contains("delivery=" + deliveryId + " resent=" + resentId)
                    .contains("storedOrdinal=5")
                    .contains("resentOrdinal=0");
        });
    }

    @Test
    void aResendAgainstAConflictingStoredChainLeavesNoOrphanSegments() {
        InboundAdmission admitted = service.submitInbound(TENANT, channel,
                event(1, "1700:97", "please reply"));
        String deliveryId = admitted.inputId() + ":reply";
        plannedDelivery(admitted.sessionId(), deliveryId, admitted.routeId(),
                "The build is green.", 2);
        service.claimDeliveries(TENANT, channel, 16);
        // The Harness mints deliveryId + ":r1"; pre-create that id naming a
        // different first segment, as an already-issued conflicting chain.
        // Harness は deliveryId に ":r1" を付けた ID を生成する。すでに発行済みで競合する配送列として、
        // この ID に別の先頭セグメントを持つ行を先に用意する。
        String resentId = deliveryId + ":r1";
        new JdbcChannelDeliveryRepository(jdbc).findOrCreate(
                new ChannelDeliveryRepository.ChannelDelivery(TENANT, channel,
                        resentId, "other:0", 0, "planned", null, 0, 0, 1));
        segmentLedger.plan(TENANT, channel, resentId,
                List.of(new SegmentLedger("other:0", 0, null)));
        ch.qos.logback.classic.Logger serviceLog =
                (ch.qos.logback.classic.Logger) org.slf4j.LoggerFactory
                        .getLogger(ManagedChannelService.class);
        ch.qos.logback.core.read.ListAppender<ch.qos.logback.classic.spi.ILoggingEvent>
                logged = new ch.qos.logback.core.read.ListAppender<>();
        logged.start();
        serviceLog.addAppender(logged);
        try {
            assertThatThrownBy(() -> service.resend(TENANT, channel, deliveryId))
                    .isInstanceOf(ManagedAgentException.class)
                    .satisfies(e -> {
                        assertThat(((ManagedAgentException) e).getStatus()).isEqualTo(409);
                        assertThat(((ManagedAgentException) e).getCode())
                                .isEqualTo("channel_delivery_conflict");
                    });
        } finally {
            serviceLog.detachAppender(logged);
            logged.stop();
        }
        // The refused chain planned nothing: only the original row remains.
        // 拒否した配送列では何も計画されず、元の行だけが残る。
        assertThat(segmentLedger.list(TENANT, channel, resentId))
                .extracting(SegmentLedger::segmentId)
                .containsExactly("other:0");
        // No claim row may survive the refusal: the reconciler converges from
        // claim rows without this guard, so a stray claim would import the
        // refused chain on the next sweep.
        // 拒否後は処理権の行を残してはならない。照合処理はこのガードを通さず処理権の行から同期するため、
        // 残すと次の走査で拒否した配送列を取り込んでしまう。
        assertThat(instances.findClaim(TENANT, channel, resentId)).isEmpty();
        // The two segment ids genuinely differ here, so the WARN must name
        // which side is the stored truth; swapping the two id arguments reds.
        // It must also name the old chain as delivery= and the new as resent=.
        // ここでは 2 つのセグメント ID が実際に異なる。WARN で保存済みの正本がどちらかを明示し、
        // 両引数を取り違えれば検査が失敗するようにする。旧配送列は delivery=、新配送列は resent=
        // と示す必要もある。
        assertThat(logged.list).anySatisfy(event -> {
            assertThat(event.getLevel())
                    .isEqualTo(ch.qos.logback.classic.Level.WARN);
            assertThat(event.getFormattedMessage())
                    .contains("channel resend identity conflict")
                    .contains("delivery=" + deliveryId + " resent=" + resentId)
                    .contains("storedSegment=other:0")
                    .contains("resentSegment=" + deliveryId + ":0");
        });
    }

    @Test
    void aResendDivergingAfterTheFirstSegmentIsRejected() {
        InboundAdmission admitted = service.submitInbound(TENANT, channel,
                event(1, "1700:112", "please reply"));
        String deliveryId = admitted.inputId() + ":reply";
        plannedDelivery(admitted.sessionId(), deliveryId, admitted.routeId(),
                "The build is green.", 2);
        service.claimDeliveries(TENANT, channel, 16);
        // The stored chain under the resent id shares segment 0 with the
        // Harness answer but diverges at ordinal 1. The first-segment guard
        // alone would pass, and INSERT IGNORE (unique on segment_id, not
        // ordinal) would splice the answer's second segment in beside the
        // stored one — a mixed chain with two rows at ordinal 1.
        String resentId = deliveryId + ":r1";
        new JdbcChannelDeliveryRepository(jdbc).findOrCreate(
                new ChannelDeliveryRepository.ChannelDelivery(TENANT, channel,
                        resentId, deliveryId + ":0", 0, "planned", null, 0, 0, 2));
        segmentLedger.plan(TENANT, channel, resentId, List.of(
                new SegmentLedger(deliveryId + ":0", 0, null),
                new SegmentLedger("other:1", 1, null)));
        ch.qos.logback.classic.Logger serviceLog =
                (ch.qos.logback.classic.Logger) org.slf4j.LoggerFactory
                        .getLogger(ManagedChannelService.class);
        ch.qos.logback.core.read.ListAppender<ch.qos.logback.classic.spi.ILoggingEvent>
                logged = new ch.qos.logback.core.read.ListAppender<>();
        logged.start();
        serviceLog.addAppender(logged);
        try {
            assertThatThrownBy(() -> service.resend(TENANT, channel, deliveryId))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                        assertThat(error.getStatus()).isEqualTo(409);
                        assertThat(error.getCode())
                                .isEqualTo("channel_delivery_conflict");
                        assertThat(error.getMessage())
                                .isEqualTo("The resent delivery id already names a"
                                        + " different stored chain.");
                    });
        } finally {
            serviceLog.detachAppender(logged);
            logged.stop();
        }
        // The divergent segment was refused, not spliced: the stored chain is
        // intact and the answer's second segment was never planned.
        // 不一致のセグメントは混ぜ込まず拒否した。保存済みの配送列は元どおりで、応答の 2
        // つ目のセグメントは計画されていない。
        assertThat(segmentLedger.list(TENANT, channel, resentId))
                .extracting(SegmentLedger::segmentId)
                .containsExactly(deliveryId + ":0", "other:1");
        assertThat(instances.findClaim(TENANT, channel, resentId)).isEmpty();
        // The WARN names the diverging position and both segment identities —
        // the counts alone would be equal here and say nothing.
        // WARN には不一致の位置と両方のセグメント識別子を含める。ここでは両方の件数が等しいため、
        // 件数だけでは違いを示せない。
        assertThat(logged.list).anySatisfy(event -> {
            assertThat(event.getLevel())
                    .isEqualTo(ch.qos.logback.classic.Level.WARN);
            assertThat(event.getFormattedMessage())
                    .contains("channel resend chain conflict")
                    .contains("delivery=" + deliveryId + " resent=" + resentId)
                    .contains("position=1")
                    .contains("storedSegment=other:1")
                    .contains("resentSegment=" + deliveryId + ":1");
        });
        // The refusal must be durable: the funnel committed the resent record
        // as planned, and the sweep discovers pending work from the journal, so
        // it would otherwise re-import the record and splice the divergent
        // segment. The sweep must refuse it and settle it out of the pending set.
        // Assert the named retirement state, not merely "not pending": a
        // claim_delivery would also leave the pending set but is not the step
        // the authority admits for a never-dispatched chain (verify-pr F6).
        // 拒否は永続化する必要がある。共通処理は再送レコードを planned でコミットし、走査はジャーナル
        // から未処理の作業を探すため、このままでは不一致のセグメントを再度取り込んで混ぜてしまう。
        // 走査が拒否して確定し、pending の集合から除く必要がある。単に pending でないことではなく、
        // 所定の退役状態を検証する。claim_delivery でも集合からは外れるが、未ディスパッチの配送列
        // に対して正本が許す遷移ではない（verify-pr F6）。
        service.claimDeliveries(TENANT, channel, 16);
        assertThat(segmentLedger.list(TENANT, channel, resentId))
                .extracting(SegmentLedger::segmentId)
                .containsExactly(deliveryId + ":0", "other:1");
        assertThat(jdbc.queryForObject("SELECT delivery_state FROM ma_session_record"
                        + " WHERE tenant_id = ? AND session_id = ? AND record_id = ?",
                String.class, TENANT, admitted.sessionId(), resentId))
                .isEqualTo("cancelled");
    }

    @Test
    void aResendWhoseStoredChainKeepsIdsButShiftsAnOrdinalIsRejected() {
        InboundAdmission admitted = service.submitInbound(TENANT, channel,
                event(1, "1700:117", "please reply"));
        String deliveryId = admitted.inputId() + ":reply";
        plannedDelivery(admitted.sessionId(), deliveryId, admitted.routeId(),
                "The build is green.", 2);
        service.claimDeliveries(TENANT, channel, 16);
        // The stored chain keeps both carried segment ids but places the second
        // at ordinal 5: the segmentId comparison alone matches at every position,
        // so the ordinal half of firstChainDivergence must reject. Dropping the
        // ordinal comparison reds here (verify-pr F5).
        // 保存済み配送列は引き継いだ 2 つの ID を保つが、2 つ目を通し番号 5 に置く。全位置で segmentId
        // の比較が一致するため、firstChainDivergence の通し番号の比較が拒否しなければならない。
        // これを削ると検査が失敗する（verify-pr F5）。
        String resentId = deliveryId + ":r1";
        new JdbcChannelDeliveryRepository(jdbc).findOrCreate(
                new ChannelDeliveryRepository.ChannelDelivery(TENANT, channel,
                        resentId, deliveryId + ":0", 0, "planned", null, 0, 0, 2));
        segmentLedger.plan(TENANT, channel, resentId, List.of(
                new SegmentLedger(deliveryId + ":0", 0, null),
                new SegmentLedger(deliveryId + ":1", 5, null)));
        assertThatThrownBy(() -> service.resend(TENANT, channel, deliveryId))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode())
                            .isEqualTo("channel_delivery_conflict");
                });
        assertThat(segmentLedger.list(TENANT, channel, resentId))
                .extracting(SegmentLedger::segmentId)
                .containsExactly(deliveryId + ":0", deliveryId + ":1");
    }

    @Test
    void aResendWhoseStoredChainIsAPrefixConverges() {
        InboundAdmission admitted = service.submitInbound(TENANT, channel,
                event(1, "1700:113", "please reply"));
        String deliveryId = admitted.inputId() + ":reply";
        plannedDelivery(admitted.sessionId(), deliveryId, admitted.routeId(),
                "The build is green.", 2);
        service.claimDeliveries(TENANT, channel, 16);
        // A partly materialized chain is a valid transient: plan() inserts row
        // by row and the claim sweep may have written segment 0 of the resent
        // record before resend() reads the guard. The stored prefix must
        // converge (the plan completes it), not be refused as a divergence.
        // 配送列が途中まで生成された状態は正当な一時状態である。plan() は 1 行ずつ挿入するため、
        // resend() がガードを読むまでに処理権の走査が再送レコードのセグメント 0 を書いている場合がある。
        // 保存済みの先頭部分は不一致として拒否せず、計画を完了して状態を一致させる。
        String resentId = deliveryId + ":r1";
        new JdbcChannelDeliveryRepository(jdbc).findOrCreate(
                new ChannelDeliveryRepository.ChannelDelivery(TENANT, channel,
                        resentId, deliveryId + ":0", 0, "planned", null, 0, 0, 1));
        segmentLedger.plan(TENANT, channel, resentId,
                List.of(new SegmentLedger(deliveryId + ":0", 0, null)));
        ResendResponse resent = service.resend(TENANT, channel, deliveryId);
        assertThat(resent.deliveryId()).isEqualTo(resentId);
        assertThat(segmentLedger.list(TENANT, channel, resentId))
                .extracting(SegmentLedger::segmentId)
                .containsExactly(deliveryId + ":0", deliveryId + ":1");
    }

    @Test
    void aResendWhoseStoredChainIsLongerThanThePlanIsRejected() {
        InboundAdmission admitted = service.submitInbound(TENANT, channel,
                event(1, "1700:115", "please reply"));
        String deliveryId = admitted.inputId() + ":reply";
        plannedDelivery(admitted.sessionId(), deliveryId, admitted.routeId(),
                "The build is green.", 2);
        service.claimDeliveries(TENANT, channel, 16);
        // The stored chain has an extra segment beyond the plan: a divergence,
        // refused as 409 — not an index past the plan's end.
        // 保存済みの配送列に計画より余分な末尾セグメントがあれば不一致である。計画の末尾を超えて参照せ
        // ず、409 で拒否する。
        String resentId = deliveryId + ":r1";
        new JdbcChannelDeliveryRepository(jdbc).findOrCreate(
                new ChannelDeliveryRepository.ChannelDelivery(TENANT, channel,
                        resentId, deliveryId + ":0", 0, "planned", null, 0, 0, 3));
        segmentLedger.plan(TENANT, channel, resentId, List.of(
                new SegmentLedger(deliveryId + ":0", 0, null),
                new SegmentLedger(deliveryId + ":1", 1, null),
                new SegmentLedger("extra:2", 2, null)));
        assertThatThrownBy(() -> service.resend(TENANT, channel, deliveryId))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode())
                            .isEqualTo("channel_delivery_conflict");
                });
        assertThat(segmentLedger.list(TENANT, channel, resentId))
                .extracting(SegmentLedger::segmentId)
                .containsExactly(deliveryId + ":0", deliveryId + ":1", "extra:2");
    }

    @Test
    void aReplayOfAPartlyReceiptedChainConverges() {
        InboundAdmission admitted = service.submitInbound(TENANT, channel,
                event(1, "1700:114", "please reply"));
        String deliveryId = admitted.inputId() + ":reply";
        plannedDelivery(admitted.sessionId(), deliveryId, admitted.routeId(),
                "The build is green.", 2);
        service.claimDeliveries(TENANT, channel, 16);
        ResendResponse resent = service.resend(TENANT, channel, deliveryId);
        // The stored chain gains a receipt; the replayed resend carries none.
        // The chain comparison ignores receipts, so the replay converges.
        // 保存済みの配送列に受領記録が加わり、再送の再生側には記録がなくても、配送列の比較は受領記録を
        // 無視するため同じ状態に収束する。
        service.receipt(TENANT, channel, resent.deliveryId(),
                new ReceiptRequest("accepted", 0, "<m0@example.com>", null));
        ResendResponse replayed = service.resend(TENANT, channel, deliveryId);
        assertThat(replayed.deliveryId()).isEqualTo(resent.deliveryId());
        assertThat(segmentLedger.list(TENANT, channel, resent.deliveryId()))
                .extracting(SegmentLedger::providerReceipt)
                .containsExactly("<m0@example.com>", null);
    }

    @Test
    void deliveryRowsAreCreatedOnlyAfterTheirSegmentsArePlanned() {
        InboundAdmission admitted = service.submitInbound(TENANT, channel,
                event(1, "1700:98", "please reply"));
        String deliveryId = admitted.inputId() + ":reply";
        plannedDelivery(admitted.sessionId(), deliveryId, admitted.routeId(),
                "The build is green.", 2);
        ChannelDeliveryRepository delegate = new JdbcChannelDeliveryRepository(jdbc);
        ChannelDeliveryRepository observing = new ChannelDeliveryRepository() {
            @Override
            public ChannelDelivery findOrCreate(ChannelDelivery candidate) {
                assertThat(segmentLedger.list(TENANT, channel,
                        candidate.deliveryId()))
                        .as("segments planned before the delivery row is visible")
                        .isNotEmpty();
                return delegate.findOrCreate(candidate);
            }

            @Override
            public java.util.Optional<ChannelDelivery> find(String tenantId,
                    String channelId, String deliveryId) {
                return delegate.find(tenantId, channelId, deliveryId);
            }

            @Override
            public ChannelDelivery transition(String tenantId, String channelId,
                    String deliveryId, String expectedState, String state,
                    String providerReceipt) {
                return delegate.transition(tenantId, channelId, deliveryId,
                        expectedState, state, providerReceipt);
            }

            @Override
            public ChannelDelivery transition(String tenantId, String channelId,
                    String deliveryId, String expectedState, String state,
                    String providerReceipt, long claimGeneration) {
                return delegate.transition(tenantId, channelId, deliveryId,
                        expectedState, state, providerReceipt, claimGeneration);
            }

            @Override
            public DeliveryPage listByChannel(String tenantId, String channelId,
                    DeliveryCursor before, int limit) {
                return delegate.listByChannel(tenantId, channelId, before, limit);
            }
        };
        ManagedChannelService observingService = new ManagedChannelService(
                instances, new JdbcChannelRouteRepository(jdbc), observing,
                segmentLedger, sessions, workspaces, harness, mapper,
                Duration.ofMinutes(10), clock::get);
        observingService.claimDeliveries(TENANT, channel, 16);
        expire(deliveryId);
        observingService.reconcile();
        ResendResponse resent = observingService.resend(TENANT, channel, deliveryId);
        assertThat(resent.deliveryId()).isEqualTo(deliveryId + ":r1");
    }

    @Test
    void settlesUnknownByLeaseNeverResendsAndResendsOnlyOnRequest() {
        InboundAdmission admitted = service.submitInbound(TENANT, channel,
                event(1, "1700:80", "please reply"));
        String deliveryId = admitted.inputId() + ":reply";
        plannedDelivery(admitted.sessionId(), deliveryId,
                admitted.routeId(), "Done.");
        service.claimDeliveries(TENANT, channel, 16);
        // The adapter died after the send: the lease expires, the
        // reconciler settles unknown, and nothing resends.
        // アダプターが送信後に停止した場合、リースが失効し、照合処理は unknown で確定させる。
        // 再送は起きない。
        int before = (int) harness.operations.stream()
                .filter(op -> deliveryId.equals(op.get("deliveryId")))
                .count();
        service.reconcile();
        assertThat(harness.operations.stream()
                        .filter(op -> deliveryId.equals(op.get("deliveryId")))
                        .count())
                .isEqualTo(before);
        clock.addAndGet(Duration.ofMinutes(11).toMillis());
        jdbc.update("UPDATE ma_delivery SET claimed_at = ?"
                        + " WHERE tenant_id = ? AND delivery_id = ?",
                clock.get() - Duration.ofMinutes(11).toMillis(), TENANT,
                deliveryId);
        service.reconcile();
        assertThat(harness.operations.stream()
                        .filter(op -> deliveryId.equals(op.get("deliveryId")))
                        .reduce((first, second) -> second)).get()
                .extracting(op -> op.get("kind"), op -> op.get("outcome"))
                .containsExactly("settle_delivery", "unknown");
        assertThat(service.ledger(TENANT, channel, deliveryId)).get()
                .extracting(row -> row.state()).isEqualTo("unknown");
        Map<String, Object> last = harness.operations.stream()
                .filter(op -> deliveryId.equals(op.get("deliveryId")))
                .reduce((first, second) -> second).orElseThrow();
        service.reconcile();
        assertThat(harness.operations.stream()
                        .filter(op -> deliveryId.equals(op.get("deliveryId")))
                        .reduce((first, second) -> second)).get()
                .isSameAs(last);
        assertThat(service.claimDeliveries(TENANT, channel, 16).deliveries())
                .isEmpty();

        ResendResponse resent = service.resend(TENANT, channel, deliveryId);
        assertThat(resent.possibleDuplicate()).isTrue();
        assertThat(resent.deliveryId()).isEqualTo(deliveryId + ":r1");
        assertThat(resent.resentFrom()).isEqualTo(deliveryId);
        assertThat(service.ledger(TENANT, channel, resent.deliveryId())).get()
                .extracting(row -> row.state()).isEqualTo("planned");
        assertThat(instances.findClaim(TENANT, channel, resent.deliveryId()))
                .isPresent();
        assertThat(service.ledger(TENANT, channel, deliveryId)).get()
                .extracting(row -> row.state()).isEqualTo("unknown");

        // A definitive refusal settles rejected through the same step.
        // 確定的な拒否なら同じ段階を通して rejected で確定する。
        String other = admitted.inputId() + ":other";
        plannedDelivery(admitted.sessionId(), other, admitted.routeId(),
                "Again.");
        service.claimDeliveries(TENANT, channel, 16);
        assertThat(service.receipt(TENANT, channel, other,
                new ReceiptRequest("rejected", null, null, null)).state())
                .isEqualTo("rejected");
    }

    @Test
    void keepsADeterministicHarnessFourHundredAsFourHundred() {
        // A deterministic input refusal is not a server failure: widening
        // the hop's 400 to 503 would hide it from the adapter's
        // permanent-refusal branch, so the classification must survive.
        // 入力が規則上受理できないことはサーバー障害ではない。中継時に 400 を一律に 503 にすると、
        // アダプターの恒久的な拒否の分岐に届かないため、分類を維持する必要がある。
        com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure refused =
                org.mockito.Mockito.mock(
                        com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure.class);
        org.mockito.Mockito.when(refused.getStatusCode()).thenReturn(400);
        org.mockito.Mockito.when(refused.getResponseBody())
                .thenReturn("{\"error\":{\"code\":\"invalid_channel_operation\"}}");
        harness.submitErrors.add(refused);
        assertThatThrownBy(() -> service.submitInbound(TENANT, channel,
                event(1, "1700:98", "hello")))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus())
                            .isEqualTo(400);
                    assertThat(error.getCode())
                            .isEqualTo("invalid_channel_operation");
                });
        // The ingress row stays staged for no second drive: the adapter
        // treats this class as final.
        // アダプターはこの分類を最終結果とみなす。受信行は staged のままで、2 回目の処理は行われない。
        assertThat(route("1700:98").state()).isEqualTo("staged");
    }

    @Test
    void crossesASelfHealingHarnessConflictAsRetryable() {
        // A crashed Harness's writer lease outlives it for its duration: the
        // re-attach answers 409 until the lease lapses. The adapter drops
        // every 409, so this one must cross as the retryable 503, while a
        // deterministic channel 409 keeps its class.
        // 停止した Harness の書き込みリースは期間満了まで残り、再接続はそれまで 409 を返す。
        // アダプターはすべての 409 を破棄するため、この場合は再試行可能な 503 に変換する。
        // 一方、チャネルの確定的な 409 はそのまま保つ。
        harness.submitErrors.add(harnessError(409,
                "{\"error\":\"managed_session_writer_conflict\","
                        + "\"code\":\"managed_session_writer_conflict\"}"));
        harness.submitErrors.add(harnessError(409,
                "{\"error\":\"channel_operation_conflict\","
                        + "\"code\":\"channel_operation_conflict\"}"));
        assertThatThrownBy(() -> service.submitInbound(TENANT, channel,
                event(1, "1700:97", "hello")))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus())
                            .isEqualTo(503);
                    assertThat(error.getCode())
                            .isEqualTo("managed_session_writer_conflict");
                });
        assertThatThrownBy(() -> service.submitInbound(TENANT, channel,
                event(1, "1700:97", "hello")))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus())
                            .isEqualTo(409);
                    assertThat(error.getCode())
                            .isEqualTo("channel_operation_conflict");
                });
        // Once the lease lapses the same event admits: nothing was lost.
        // リースが失効すれば同じイベントが受理され、何も失われない。
        assertThat(service.submitInbound(TENANT, channel,
                event(1, "1700:97", "hello")).replayed()).isFalse();
    }

    @Test
    void refusesAnOwnershipMoveWhileBindingsRemain() {
        // A moved Workspace/actor must not inherit what the old owner could
        // see: every retained binding still points at a Session of the old
        // Workspace, while the new connection's read authority would answer
        // their routes and receipts (R8 P1). A binding-less re-registration
        // keeps working.
        // Workspace や実行主体を変更しても、以前の所有者に見えていた内容を引き継いではならない。
        // 保持済みのバインディングは以前の Workspace のセッションを指し続ける一方、新しい接続の読み取り
        // 権限でルートや受領記録に応答してしまうためである（R8 P1）。バインディングがなければ通常どおり
        // 再登録できる。
        service.submitInbound(TENANT, channel, event(1, "1700:90", "hi"));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM"
                        + " ma_channel_binding WHERE tenant_id = ?"
                        + " AND channel_id = ?", Integer.class, TENANT,
                channel)).isEqualTo(1);
        RegisterChannelRequest moved = new RegisterChannelRequest("email",
                "agent@example.com", 2, "other-actor", "other-workspace",
                ".", new ChannelPolicy("email", "allowlist",
                        List.of("alice@example.com"), "followup"));
        assertThatThrownBy(() -> service.register(TENANT, channel, moved))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus())
                            .isEqualTo(409);
                    assertThat(error.getCode())
                            .isEqualTo("channel_ownership_conflict");
                });
        // The refusal changed nothing: the connection keeps its owner.
        // 拒否によって状態は変わらず、接続は元の所有者を維持する。
        assertThat(instances.findInstance(TENANT, channel)).get()
                .extracting(JdbcChannelInstanceStore.ChannelInstance::workspaceId)
                .isEqualTo(WORKSPACE);
        assertThat(instances.findInstance(TENANT, channel)).get()
                .extracting(JdbcChannelInstanceStore.ChannelInstance::actorId)
                .isEqualTo(ACTOR);
        // With no binding yet, the same move class is ordinary
        // re-registration.
        // バインディングがまだなければ、同じ種類の移動は通常の再登録となる。
        String fresh = "mail-" + UUID.randomUUID();
        service.register(TENANT, fresh, moved);
        assertThat(instances.findInstance(TENANT, fresh)).get()
                .extracting(JdbcChannelInstanceStore.ChannelInstance::workspaceId)
                .isEqualTo("other-workspace");
    }

    @Test
    void keepsMonotonicGenerationInTheWriteItself() {
        // The registration race: an earlier SELECT cannot promise against a
        // row that moved forward — the monotonic check rides in the UPDATE
        // (R8 P2). Simulate the stale read with a store whose findInstance
        // answers the just-slipped snapshot.
        JdbcChannelInstanceStore.ChannelInstance snapshot = instances
                .findInstance(TENANT, channel).orElseThrow();
        assertThat(snapshot.accountGeneration()).isEqualTo(1);
        jdbc.update("UPDATE ma_channel_instance"
                        + " SET account_generation = 3"
                        + " WHERE tenant_id = ? AND channel_id = ?",
                TENANT, channel);
        JdbcChannelInstanceStore racing = new JdbcChannelInstanceStore(jdbc) {
            @Override
            public java.util.Optional<JdbcChannelInstanceStore.ChannelInstance>
                    findInstance(String tenantId, String channelId) {
                return java.util.Optional.of(
                        new JdbcChannelInstanceStore.ChannelInstance(
                                snapshot.tenantId(), snapshot.channelId(),
                                snapshot.platform(), snapshot.accountId(), 1L,
                                snapshot.state(), snapshot.actorId(),
                                snapshot.workspaceId(), snapshot.cwdRelative(),
                                snapshot.policyJson(), snapshot.createdAt(),
                                snapshot.updatedAt()));
            }
        };
        assertThatThrownBy(() -> racing.register(
                        new JdbcChannelInstanceStore.ChannelInstance(TENANT,
                                channel, "email", "agent@example.com", 2,
                                "connected", ACTOR, WORKSPACE, ".",
                                snapshot.policyJson(), 0, 0)))
                .isInstanceOfSatisfying(IllegalStateException.class, error ->
                        assertThat(error.getMessage()).isEqualTo(
                                "channel_generation_stale"));
        // The stored row never regressed.
        // 保存済みの行の状態は以前の世代に戻っていない。
        assertThat(instances.findInstance(TENANT, channel)).get()
                .extracting(
                        JdbcChannelInstanceStore.ChannelInstance::accountGeneration)
                .isEqualTo(3L);
    }

    @Test
    void keepsTheOwnershipGuardAtomicAgainstARacingBind()
            throws InterruptedException {
        // R10 P2: the binding-count pre-check and the UPDATE must not be two
        // separate statements — a bind committed between them would slip
        // the move past. Hold the COUNT at a latch until the bind commits,
        // then the UPDATE's own subquery must still flatten the write to
        // zero rows.
        service.submitInbound(TENANT, channel, event(1, "1710:1", "hi"));
        java.util.concurrent.CountDownLatch atCount =
                new java.util.concurrent.CountDownLatch(1);
        java.util.concurrent.CountDownLatch bound =
                new java.util.concurrent.CountDownLatch(1);
        JdbcTemplate latching = new ManagedSchemaJdbcTemplate(jdbc.getDataSource()) {
            @Override
            public <T> T queryForObject(String sql, Class<T> requiredType,
                    Object... args) {
                T value = super.queryForObject(sql, requiredType, args);
                if (sql.contains(
                        "SELECT COUNT(*) FROM ma_channel_binding")) {
                    atCount.countDown();
                    try {
                        bound.await();
                    } catch (InterruptedException error) {
                        throw new RuntimeException(error);
                    }
                }
                return value;
            }
        };
        JdbcChannelInstanceStore.ChannelInstance snapshot = instances
                .findInstance(TENANT, channel).orElseThrow();
        JdbcChannelInstanceStore racingStore = new JdbcChannelInstanceStore(latching);
        Thread binder = new Thread(() -> {
            try {
                atCount.await();
                instances.bind(new JdbcChannelInstanceStore.ChannelBinding(TENANT,
                        channel, "chrt-race", "sess-race", "chat_thread",
                        null, "alice@example.com", "thread-1",
                        instances.databaseNow()));
            } catch (InterruptedException error) {
                Thread.currentThread().interrupt();
            } finally {
                bound.countDown();
            }
        });
        binder.start();
        try {
            IllegalStateException error = assertThrows(IllegalStateException.class,
                    () -> racingStore.register(
                            new JdbcChannelInstanceStore.ChannelInstance(TENANT,
                                    channel, "email", "agent@example.com", 1,
                                    "connected", "other-actor", WORKSPACE, ".",
                                    snapshot.policyJson(), 0, 0)));
            assertThat(error.getMessage()).isEqualTo("channel_ownership_conflict");
        } finally {
            binder.interrupt();
            binder.join(10_000);
        }
        // The bind raced in mid-check, and the stored connection still
        // names its original owner.
        // 検査中に関連付けが入っても、保存済みの接続が示すのは元の所有者のままである。
        assertThat(instances.findInstance(TENANT, channel)).get()
                .extracting(JdbcChannelInstanceStore.ChannelInstance::actorId)
                .isEqualTo(ACTOR);
    }

    @Test
    void sweepsPastUnprogressedClaimsInsteadOfStarvingNewerOnes() {
        // Fifty claims that never committed their claimed delivery (the
        // record stays planned) crowd the sweep page; a live claim on a
        // sibling channel must not starve behind them (R8 P2).
        List<String> stalled = new ArrayList<>();
        ChannelDeliveryRepository repo = new JdbcChannelDeliveryRepository(
                jdbc);
        for (int i = 0; i < 50; i++) {
            InboundAdmission admitted = service.submitInbound(TENANT, channel,
                    event(1, "1800:" + (100 + i), "q" + i));
            String deliveryId = admitted.inputId() + ":reply";
            plannedDelivery(admitted.sessionId(), deliveryId,
                    admitted.routeId(), "Done.");
            repo.findOrCreate(new ChannelDeliveryRepository.ChannelDelivery(
                    TENANT, channel, deliveryId, deliveryId + ":0", 0,
                    "planned", null, 0, 0, 1));
            instances.claim(TENANT, channel, deliveryId, admitted.sessionId());
            stalled.add(deliveryId);
        }
        for (int i = 0; i < stalled.size(); i++) {
            // Strictly ordered past-marks, each older than the next: the
            // sweep's first page is exactly this 50, ties impossible.
            jdbc.update("UPDATE ma_delivery"
                            + " SET claimed_at = ? WHERE tenant_id = ?"
                            + " AND delivery_id = ?",
                    clock.get() - Duration.ofDays(1).toMillis() - i * 1000L,
                    TENANT, stalled.get(i));
        }
        String channel2 = "mail-" + UUID.randomUUID();
        service.register(TENANT, channel2, register(1));
        InboundAdmission late = service.submitInbound(TENANT, channel2,
                event(1, "1801:1", "newer"));
        String lateDelivery = late.inputId() + ":reply";
        plannedDelivery(late.sessionId(), lateDelivery, late.routeId(),
                "Done.");
        assertThat(service.claimDeliveries(TENANT, channel2, 16).deliveries())
                .hasSize(1);
        assertThat(service.ledger(TENANT, channel2, lateDelivery)).get()
                .extracting(row -> row.state()).isEqualTo("sending");
        jdbc.update("UPDATE ma_delivery SET claimed_at = ?"
                        + " WHERE tenant_id = ? AND delivery_id = ?",
                clock.get() - Duration.ofMinutes(10).toMillis() - 30_000,
                TENANT, lateDelivery);
        // One sweep settles every unprogressed row unknown; the live claim
        // takes its turn on the next one instead of never.
        // 進行しなかった全行を 1 回の走査で unknown として確定する。生きている処理権は永久に待たされず、
        // 次の走査で順番が回る。
        service.reconcile();
        List<String> unknowns = jdbc.queryForList(
                "SELECT delivery_id FROM ma_delivery"
                        + " WHERE delivery_kind = 'CHANNEL' AND tenant_id = ? AND channel_id = ?"
                        + " AND transport_state = 'unknown'",
                String.class, TENANT, channel);
        // Every stalled row advanced; the sweep may also carry an expired
        // planned claim an earlier test of this suite left behind — the
        // page bound is proven by the live claim remaining next.
        // 停滞した各行はすべて進んだ。この走査には同じスイートの以前のテストが残した期限切れの planned
        // の処理権が含まれる場合もある。生きている処理権が次に残ることから、ページの上限を確認できる。
        assertThat(unknowns).containsAll(stalled);
        assertThat(service.ledger(TENANT, channel2, lateDelivery)).get()
                .extracting(row -> row.state()).isEqualTo("sending");
        service.reconcile();
        assertThat(service.ledger(TENANT, channel2, lateDelivery)).get()
                .extracting(row -> row.state()).isEqualTo("unknown");
    }

    private static com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure harnessError(
            int status, String body) {
        com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure error =
                org.mockito.Mockito.mock(
                        com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure.class);
        org.mockito.Mockito.when(error.getStatusCode()).thenReturn(status);
        org.mockito.Mockito.when(error.getResponseBody()).thenReturn(body);
        return error;
    }

    @Test
    void translatesADaemonGenerationFailureIntoTheRetryableEnvelope() {
        // A generation clash at the Hosted Harness is a transient daemon
        // failure, not an HTTP answer: the adapter still takes the same
        // retryable envelope an HTTP refusal produces.
        // Hosted Harness での世代の衝突は HTTP 応答ではなくデーモンの一時的な障害である。アダプターには
        // HTTP で拒否された場合と同じ再試行可能なエンベロープを返す。
        harness.throwDaemonOnceOnSubmit = true;
        assertThatThrownBy(() -> service.submitInbound(TENANT, channel,
                event(1, "1700:99", "hello")))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus())
                            .isEqualTo(503);
                    assertThat(error.getCode())
                            .isEqualTo("channel_operation_failed");
                });
        assertThat(route("1700:99").state()).isEqualTo("staged");
        // The retry lands clean: the staged row admits on the second drive.
        // 再試行が正常に成立し、staged の行は 2 回目の処理で受理される。
        InboundAdmission retried = service.submitInbound(TENANT, channel,
                event(1, "1700:99", "hello"));
        assertThat(retried.replayed()).isFalse();
        assertThat(route("1700:99").state()).isEqualTo("admitted");
    }

    @Test
    void reconcilesAClaimCommittedBeforeItsAnswerWasLost() {
        InboundAdmission admitted = service.submitInbound(TENANT, channel,
                event(1, "1700:81", "please reply"));
        String deliveryId = admitted.inputId() + ":reply";
        plannedDelivery(admitted.sessionId(), deliveryId,
                admitted.routeId(), "Done.");
        // The claim_delivery commit landed; its answer died on the wire, so
        // the ledger never stepped past planned.
        // claim_delivery のコミットは成立したが通信中に応答を失い、台帳は planned から進んでいない。
        harness.loseClaimAnswerOnce = true;
        assertThat(service.claimDeliveries(TENANT, channel, 16).deliveries())
                .isEmpty();
        assertThat(instances.findClaim(TENANT, channel, deliveryId))
                .isPresent();
        assertThat(service.ledger(TENANT, channel, deliveryId)).get()
                .extracting(row -> row.state()).isEqualTo("planned");
        assertThat(jdbc.queryForObject("SELECT delivery_state FROM"
                        + " ma_session_record"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " AND record_id = ?", String.class, TENANT,
                admitted.sessionId(), deliveryId)).isEqualTo("sending");
        // Neither recovery entry point saw the committed claim: the record
        // is sending, so no pending poll owes it, and the planned ledger
        // hid the claim from an unreconciled scan. The lease expiry routes
        // it through the ledger — converged to sending, then settled
        // unknown, never offered to another adapter.
        // コミット済みの処理権がどちらの復旧経路にも見えない状態だった。レコードは sending なので
        // pending のポーリングは対象とせず、planned の台帳状態が未照合行の走査からも隠していた。
        // リースの失効で台帳経由の処理に進み、sending に同期してから unknown で確定し、別のアダプターに
        // は渡さない。
        assertThat(service.claimDeliveries(TENANT, channel, 16).deliveries())
                .isEmpty();
        expire(deliveryId);
        service.reconcile();
        assertThat(harness.operations.getLast().get("kind"))
                .isEqualTo("settle_delivery");
        assertThat(harness.operations.getLast().get("outcome"))
                .isEqualTo("unknown");
        assertThat(service.ledger(TENANT, channel, deliveryId)).get()
                .extracting(row -> row.state()).isEqualTo("unknown");
    }

    @Test
    void convergesAReceiptCommittedBeforeItsAnswerWasLost() {
        InboundAdmission admitted = service.submitInbound(TENANT, channel,
                event(1, "1700:82", "please reply"));
        String deliveryId = admitted.inputId() + ":reply";
        plannedDelivery(admitted.sessionId(), deliveryId,
                admitted.routeId(), "Done.");
        service.claimDeliveries(TENANT, channel, 16);
        assertThat(service.ledger(TENANT, channel, deliveryId)).get()
                .extracting(row -> row.state()).isEqualTo("sending");
        // The accepted receipt committed, with the provider id, but its
        // answer died before the ledger stepped.
        // 受理した受領記録はプロバイダー ID を含めコミットされたが、台帳が進む前に応答を失った。
        harness.loseReceiptAnswerOnce = true;
        assertThatThrownBy(() -> service.receipt(TENANT, channel, deliveryId,
                new ReceiptRequest("accepted", 0, "<m1@example.com>",
                        1_750_000_000_000L)))
                .isInstanceOf(RuntimeException.class);
        assertThat(service.ledger(TENANT, channel, deliveryId)).get()
                .extracting(row -> row.state()).isEqualTo("sending");
        assertThat(jdbc.queryForObject("SELECT delivery_state FROM"
                        + " ma_session_record"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " AND record_id = ?", String.class, TENANT,
                admitted.sessionId(), deliveryId)).isEqualTo("delivered");
        // The reconciler converges from the committed record — delivered
        // with its provider receipt — and never asks the authority to
        // settle the delivered delivery unknown.
        // 照合処理はコミット済みのレコードを基準に、プロバイダーの受領記録付きの delivered へ同期する。
        // 配送済みのものを unknown で確定するよう正本に依頼することはない。
        expire(deliveryId);
        int before = harness.operations.size();
        service.reconcile();
        assertThat(harness.operations).hasSize(before);
        assertThat(service.ledger(TENANT, channel, deliveryId)).get()
                .extracting(row -> row.state()).isEqualTo("delivered");
        // The ledger copies the committed record's reported id (<m1>), not
        // one synthesized from the ordinal (<m0>): a record-to-ledger path
        // that derives the id from the ordinal reds here.
        // 台帳にコピーするのは通し番号から合成した ID（<m0>）でなく、コミット済みレコードに報告された
        // ID（<m1>）である。レコードから台帳に移す際に通し番号から導出する実装では失敗する。
        assertThat(service.ledger(TENANT, channel, deliveryId)).get()
                .extracting(row -> row.providerReceipt())
                .isEqualTo("<m1@example.com>");
    }

    @Test
    void claimsDeliveriesOwedByAnyBindingNotOnlyTheNewest() {
        InboundAdmission admitted = service.submitInbound(TENANT, channel,
                event(1, "1700:83", "please reply"));
        // Sixty-four newer threads crowd the route's binding out of any
        // newest-first window, and none of them owes a delivery.
        // より新しい 64 個のスレッドによりルートのバインディングが新しい順の検索枠から外れる。
        // それらのスレッドにはいずれも未処理の配送がない。
        for (int i = 0; i < 64; i++) {
            String crowdSession = "crowd-" + i + '-' + channel;
            jdbc.update("INSERT IGNORE INTO ma_session"
                            + " (tenant_id, session_id, agent_id, title,"
                            + " status, gmt_create, gmt_modified)"
                            + " VALUES (?, ?, 'qwen-code', 'mail thread',"
                            + " 'ACTIVE', 1, 1)",
                    TENANT, crowdSession);
            instances.bind(new JdbcChannelInstanceStore.ChannelBinding(TENANT,
                    channel, "chrt-crowd-" + i, crowdSession, "chat_thread",
                    "alice@example.com", "chat-" + i, "thread-" + i, 0));
        }
        String deliveryId = admitted.inputId() + ":reply";
        plannedDelivery(admitted.sessionId(), deliveryId,
                admitted.routeId(), "The oldest thread's reply.");
        ClaimResponse claimed = service.claimDeliveries(TENANT, channel, 16);
        assertThat(claimed.deliveries())
                .extracting(entry -> entry.deliveryId())
                .containsExactly(deliveryId);
        assertThat(claimed.deliveries().getFirst().text())
                .isEqualTo("The oldest thread's reply.");
    }

    @Test
    void servesChannelsWithTheirRoutesToReadersOnly() {
        service.submitInbound(TENANT, channel, event(1, "1700:90", "a"));
        service.submitInbound(TENANT, channel, event(1, "1700:91", "b"));
        PublicList<PublicChannel> listed = service.listChannels(TENANT, ACTOR,
                null, 100);
        PublicChannel listedChannel = listed.data().stream()
                .filter(entry -> entry.id().equals(channel)).findFirst()
                .orElseThrow();
        assertThat(listedChannel.id()).isEqualTo(channel);
        assertThat(listedChannel.object()).isEqualTo("agent.channel");
        assertThat(listedChannel.platform()).isEqualTo("email");
        assertThat(listedChannel.state()).isEqualTo("connected");
        // Two bindings created inside one database millisecond tie on
        // gmt_create and order by route key, so only the set is pinned.
        // 同じデータベース時刻の 1 ミリ秒内に作成した 2 つのバインディングは gmt_create が同じで、
        // ルートキーで順序が決まる。ここでは集合だけを確認する。
        assertThat(listedChannel.routes())
                .extracting(r -> r.platformEventId())
                .containsExactlyInAnyOrder("1700:90", "1700:91");
        assertThat(listedChannel.routes().getFirst().state())
                .isEqualTo("admitted");
        assertThat(listedChannel.routes().getFirst().inputId())
                .startsWith("chin-");
        assertThat(service.listChannels(TENANT, "stranger", null, 20).data())
                .isEmpty();
        assertThatThrownBy(() -> service.listDeliveries(TENANT, "stranger",
                channel, null, 20))
                .isInstanceOf(ManagedAgentException.class)
                .extracting(e -> ((ManagedAgentException) e).getCode())
                .isEqualTo("channel_not_found");
        assertThatThrownBy(() -> service.listChannels(TENANT, ACTOR, "!!",
                20))
                .isInstanceOf(ManagedAgentException.class)
                .extracting(e -> ((ManagedAgentException) e).getCode())
                .isEqualTo("invalid_cursor");
        assertThatThrownBy(() -> service.listChannels(TENANT, ACTOR, null,
                0))
                .isInstanceOf(ManagedAgentException.class)
                .extracting(e -> ((ManagedAgentException) e).getCode())
                .isEqualTo("invalid_limit");
    }

    @Test
    void stagesAttachmentDigestsOnTheIngressRow() throws Exception {
        byte[] bytes = "hello".getBytes(StandardCharsets.UTF_8);
        InboundEventRequest event = new InboundEventRequest(1, "1700:95", 1,
                new RouteScope("chat_thread", null, "alice@example.com",
                        "thread-1"),
                "alice@example.com", "alice@example.com", "thread-1", null,
                "see attachment", List.of(new InboundAttachment("notes.txt",
                        "text/plain",
                        Base64.getEncoder().encodeToString(bytes))), null);
        service.submitInbound(TENANT, channel, event);
        String refs = route("1700:95").stagedAttachmentRefs().toString();
        assertThat(refs).contains("sha256:" + HexFormat.of().formatHex(
                MessageDigest.getInstance("SHA-256").digest(bytes)));
        @SuppressWarnings("unchecked")
        List<Map<String, Object>> sent = (List<Map<String, Object>>) harness
                .operations.getLast().get("attachments");
        assertThat(sent).hasSize(1);
        assertThat(sent.getFirst().get("fileName")).isEqualTo("notes.txt");
    }

    /** A planned channel_delivery row as the Session store projects it.
     * セッションストアが投影する形の、planned の channel_delivery 行。
     */
    private void plannedDelivery(String sessionId, String deliveryId,
            String routeId, String text) {
        plannedDelivery(sessionId, deliveryId, routeId, text, 1);
    }

    private void plannedDelivery(String sessionId, String deliveryId,
            String routeId, String text, int segmentCount) {
        StringBuilder segments = new StringBuilder();
        List<Map<String, Object>> chain = new ArrayList<>();
        for (int i = 0; i < segmentCount; i++) {
            if (i > 0) {
                segments.append(',');
            }
            segments.append("""
                    {"segmentId":"%s:%d","ordinal":%d,
                     "contentRef":{"resourceId":"s%d","kind":"managed-channel-segment","schemaVersion":1,"byteLength":1,"digest":"%s"},
                     "receipt":null}"""
                    .formatted(deliveryId, i, i, i, "b".repeat(64)));
            Map<String, Object> segment = new LinkedHashMap<>();
            segment.put("ordinal", i);
            segment.put("segmentId", deliveryId + ":" + i);
            segment.put("providerMessageId", null);
            chain.add(segment);
        }
        writeDeliveryRecord(sessionId, deliveryId, routeId, segments.toString());
        harness.replies.put(deliveryId, text);
        harness.chainSegments.put(deliveryId, chain);
    }

    /** Inserts the delivery record — the ma_resource body plus its
     * ma_session_record line — that the claim sweep selects, as the funnel's
     *
     * 共通処理の計画コミットと同じく、処理権の走査が取得する配送レコードを挿入する。
     * 内容は ma_resource の本体と、それに対応する ma_session_record の行である。
     * plan commit does. */
    private void writeDeliveryRecord(String sessionId, String deliveryId,
            String routeId, String segmentsJson) {
        String resourceId = UUID.randomUUID().toString();
        String body = """
                {"deliveryId":"%s","routeId":"%s","routeRevision":1,
                 "sourceTurnId":"turn","contentRef":{"resourceId":"r","kind":"managed-channel-reply","schemaVersion":1,"byteLength":1,"digest":"%s"},
                 "segments":[%s],
                 "cancelRequested":false,
                 "run":{"state":"admitted","reason":null,"definition":null,"executionCallId":null,"effectId":"%s","dispatchId":null,"deliveryId":"%s","execution":null,"runtime":null,"delivery":{"target":"channel","state":"planned"}}}
                """.formatted(deliveryId, routeId, "a".repeat(64), segmentsJson,
                deliveryId, deliveryId);
        jdbc.update("INSERT INTO ma_resource (tenant_id, workspace_id, session_id, resource_id, kind, schema_version, byte_length, sha256, storage_kind, inline_bytes, publish_command_id, state, gmt_create) VALUES (?, ?, ?, ?, 'managed-channel_delivery', 1, ?, ?, 'MYSQL_INLINE', ?, ?, 'REFERENCED', " + ManagedSchemaTime.SQL_NOW + ")",
                TENANT, WORKSPACE, sessionId, resourceId,
                body.length(), "c".repeat(64),
                body.getBytes(StandardCharsets.UTF_8), "publish-" + resourceId);
        jdbc.update("INSERT INTO ma_session_record"
                        + " (tenant_id,"
                        + " workspace_id, session_id, domain, record_id,"
                        + " operation_id, revision, record_resource_id,"
                        + " task_kind, task_state, delivery_target,"
                        + " delivery_state, gmt_create)"
                        + " VALUES (?, ?, ?, 'channel_delivery', ?, ?,"
                        + " 1, ?, NULL, NULL, 'channel', 'planned', ?)",
                TENANT, WORKSPACE, sessionId, deliveryId, "d".repeat(64),
                resourceId, clock.get());
    }

    /** Commits a resent chain's record carrying the given segments, so the
     *
     * 指定セグメントを含む再送配送列のレコードをコミットする。これによりほかの planned の配送と同じ
     * ように処理権の走査から返せる。
     * claim sweep can hand the chain back like any planned delivery. */
    private void commitDeliveryRecord(String sessionId, String deliveryId,
            List<Map<String, Object>> segments) {
        StringBuilder segmentsJson = new StringBuilder();
        for (Map<String, Object> segment : segments) {
            if (segmentsJson.length() > 0) {
                segmentsJson.append(',');
            }
            int ordinal = ((Number) segment.get("ordinal")).intValue();
            segmentsJson.append("""
                    {"segmentId":"%s","ordinal":%d,
                     "contentRef":{"resourceId":"s%d","kind":"managed-channel-segment","schemaVersion":1,"byteLength":1,"digest":"%s"},
                     "receipt":null}"""
                    .formatted(segment.get("segmentId"), ordinal, ordinal,
                            "b".repeat(64)));
        }
        writeDeliveryRecord(sessionId, deliveryId, "chrt-" + "e".repeat(64),
                segmentsJson.toString());
    }

    /** The record body gains one committed receipt per segment, as the
     *
     * コントロールプレーンへの応答を失う間にもセッションストアが書き込むのと同様、レコード本体には各
     * セグメントのコミット済み受領記録が 1 件ずつ加わる。
     * Session store writes them while the control plane's answers are lost. */
    private void mirrorSegmentReceipts(String sessionId, String deliveryId,
            int segmentCount) {
        mirrorReceipts(sessionId, deliveryId, segmentCount,
                ordinal -> "<m" + ordinal + "@example.com>");
    }

    /** The record body gains the committed segment receipts, as the Session
     * store writes them with the partial or delivered revision: each receipt
     * echoes the provider id the adapter reported for that ordinal, and an
     *
     * partial または delivered のリビジョンでセッションストアが書くのと同様に、レコード本体に
     * コミット済みのセグメント受領記録を追加する。各記録はその通し番号についてアダプターが報告した
     * プロバイダー ID を保持し、未送信セグメントには受領記録を付けない。
     * unsent segment keeps no receipt. */
    private void mirrorReceiptIntoRecord(String sessionId,
            String deliveryId) {
        mirrorReceipts(sessionId, deliveryId, Integer.MAX_VALUE,
                ordinal -> harness.segmentReceiptId(deliveryId, ordinal));
    }

    /** Stamps the record's segments below {@code segmentCount} with the
     * receipt id the policy supplies (null leaves the segment unsent),
     * rewriting the resource body exactly as the Session store does and
     *
     * segmentCount 未満の位置の各セグメントに、ポリシーが指定する受領 ID を記録する。null の場合は未
     * 送信のままとする。セッションストアと同じ方法でリソース本体を書き換え、配送列のセグメント状態を
     * 一致させる。
     * keeping the chain's segment state current with it. */
    private void mirrorReceipts(String sessionId, String deliveryId,
            int segmentCount, java.util.function.IntFunction<String> receiptId) {
        RecordBody body = recordBody(sessionId, deliveryId);
        if (body == null) {
            return;
        }
        for (JsonNode segment : body.tree().path("segments")) {
            int ordinal = segment.path("ordinal").asInt();
            if (ordinal >= segmentCount) {
                continue;
            }
            String id = receiptId.apply(ordinal);
            if (id == null) {
                continue;
            }
            ObjectNode receipt = mapper.createObjectNode();
            receipt.put("providerMessageId", id);
            receipt.put("acceptedAt", 1_750_000_000_000L);
            ((ObjectNode) segment).set("receipt", receipt);
            harness.setSegmentReceipt(deliveryId, ordinal, id);
        }
        try {
            jdbc.update("UPDATE ma_resource"
                            + " SET inline_bytes = ?"
                            + " WHERE tenant_id = ? AND resource_id = ?",
                    mapper.writeValueAsString(body.tree())
                            .getBytes(StandardCharsets.UTF_8),
                    TENANT, body.resourceId());
        } catch (JsonProcessingException error) {
            throw new IllegalStateException(error);
        }
    }

    /** The provider message ids the committed record body holds, in ordinal
     *
     * コミット済み本体が保持するプロバイダーメッセージ ID を通し番号順に返す。未受領のセグメントは
     * null となる。
     * order (null for a segment without a receipt). */
    private List<String> recordSegmentReceipts(String sessionId, String deliveryId) {
        RecordBody body = recordBody(sessionId, deliveryId);
        if (body == null) {
            throw new IllegalStateException("no record for " + deliveryId);
        }
        List<String> receipts = new ArrayList<>();
        for (JsonNode segment : body.tree().path("segments")) {
            JsonNode receipt = segment.path("receipt");
            receipts.add(receipt.isObject()
                    && receipt.path("providerMessageId").isTextual()
                    ? receipt.path("providerMessageId").asText() : null);
        }
        return receipts;
    }

    /** The committed delivery record body and its resource id, located by the
     * deliveryId the body carries — one session can hold several delivery
     *
     * 本体にある deliveryId で位置を特定した、コミット済み配送レコード本体とリソース ID。
     * 1 セッションには複数の配送リソースがあり得る。一致する行がなければ null を返す。
     * resources. Null when no row matches. */
    private RecordBody recordBody(String sessionId, String deliveryId) {
        for (Map<String, Object> row : jdbc.query(
                "SELECT resource_id, inline_bytes"
                        + " FROM ma_resource"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " AND kind = ?"
                        + " AND state = 'REFERENCED'",
                (row, index) -> com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows.read(row), TENANT, sessionId, "managed-channel_delivery")) {
            JsonNode tree;
            try {
                tree = mapper.readTree(
                        new String((byte[]) row.get("inline_bytes"),
                                StandardCharsets.UTF_8));
            } catch (JsonProcessingException error) {
                throw new IllegalStateException(error);
            }
            if (deliveryId.equals(tree.path("deliveryId").asText())) {
                return new RecordBody(tree, String.valueOf(row.get("resource_id")));
            }
        }
        return null;
    }

    private record RecordBody(JsonNode tree, String resourceId) {
    }

    private List<com.alibaba.qwen.code.managedagent.contracts.persistence.ChannelRouteRepository.ChannelRoute> routes() {
        return new JdbcChannelRouteRepository(jdbc).listByChannel(TENANT, channel, null, 100).routes();
    }

    private com.alibaba.qwen.code.managedagent.contracts.persistence.ChannelRouteRepository.ChannelRoute route(String eventId) {
        return routes().stream().filter(route -> eventId.equals(route.platformEventId())).findFirst().orElseThrow();
    }

    /** Back-dates the claim so the reconciler sees it as expired. （処理権の日付を過去にして、照合処理が失効済みとして検出できるようにする。） */
    private void expire(String deliveryId) {
        jdbc.update("UPDATE ma_delivery SET claimed_at = ?"
                        + " WHERE tenant_id = ? AND delivery_id = ?",
                clock.get() - Duration.ofMinutes(11).toMillis(), TENANT,
                deliveryId);
    }

    /** Answers the channel operations the way the hosted funnel does. （ホスト型の共通処理経路と同じようにチャネル操作に応答する。） */
    interface Projection {
        void deliveryState(String sessionId, String deliveryId, String state);

        void commitDelivery(String sessionId, String deliveryId,
                List<Map<String, Object>> segments);
    }

    static final class RecordingHarness implements HarnessConnector {
        final List<Map<String, Object>> operations = new ArrayList<>();
        final Map<String, String> replies = new LinkedHashMap<>();
        // Each chain's segments as the committed record holds them: ordinal,
        // segmentId and the provider id once receipted (null while unsent).
        // Both the receipt path and the record mirror keep this current, so
        // the claim filter and the delivery view read one source of truth.
        // コミット済みレコードが保持する各配送列のセグメント。通し番号、segmentId、受領後はプロバイダー
        // ID を持ち、未送信の間は ID が null である。受領処理とレコードの反映がともにこれを更新する
        // ので、処理権のフィルターと配送表示は同じ正本を読む。
        final Map<String, List<Map<String, Object>>> chainSegments =
                new LinkedHashMap<>();
        private final Map<String, Map<String, Object>> inputs =
                new LinkedHashMap<>();
        private final Map<String, String> deliveryStates =
                new LinkedHashMap<>();
        private final Projection projection;
        boolean loseAnswerOnce;
        boolean loseClaimAnswerOnce;
        boolean loseReceiptAnswerOnce;
        boolean throwDaemonOnceOnSubmit;
        java.util.Queue<com.alibaba.qwen.code.managedagent.harness.contracts.HarnessFailure>
                submitErrors = new java.util.ArrayDeque<>();

        RecordingHarness(Projection projection) {
            this.projection = projection;
        }

        @Override
        public boolean isAvailable() {
            return true;
        }

        @Override
        public Attachment createOrLoad(String tenantId, String sessionId,
                boolean loadExisting) {
            return new Attachment("boot");
        }

        @Override
        public Admission submit(String tenantId, String sessionId,
                String promptId, List<Map<String, Object>> input,
                String payloadDigest) {
            throw new UnsupportedOperationException();
        }

        @Override
        public SourceStream stream(String tenantId, String sessionId,
                long lastEventId, String eventEpoch) {
            throw new UnsupportedOperationException();
        }

        @Override
        public void cancel(String tenantId, String sessionId) {
        }

        @Override
        public void rename(String tenantId, String sessionId, String title) {
        }

        @Override
        public String closeSession(String tenantId, String sessionId) {
            return "boot";
        }

        @Override
        public Map<String, Object> runChannelOperation(String tenantId,
                String sessionId, Map<String, Object> body) {
            operations.add(new LinkedHashMap<>(body));
            Map<String, Object> answer = new LinkedHashMap<>();
            answer.put("operationId", body.get("operationId"));
            answer.put("state", "settled");
            String kind = String.valueOf(body.get("kind"));
            String deliveryId = String.valueOf(body.get("deliveryId"));
            switch (kind) {
                case "submit_input" -> {
                    if (!submitErrors.isEmpty()) {
                        throw submitErrors.poll();
                    }
                    if (throwDaemonOnceOnSubmit) {
                        throwDaemonOnceOnSubmit = false;
                        throw new com.alibaba.qwen.code.managedagent.harness.contracts.HarnessFailure(
                                "generation changed");
                    }
                    String inputId = String.valueOf(body.get("inputId"));
                    boolean replayed = inputs.containsKey(inputId);
                    inputs.putIfAbsent(inputId, body);
                    if (loseAnswerOnce) {
                        loseAnswerOnce = false;
                        throw new IllegalStateException(
                                "answer lost after commit");
                    }
                    answer.put("inputId", inputId);
                    answer.put("turnId", inputId);
                    answer.put("routeId", "chrt-" + "e".repeat(64));
                    answer.put("routeRevision", 1L);
                    answer.put("replayed", replayed);
                }
                case "claim_delivery" -> {
                    deliveryStates.put(deliveryId, "sending");
                    projection.deliveryState(sessionId, deliveryId, "sending");
                    if (loseClaimAnswerOnce) {
                        loseClaimAnswerOnce = false;
                        throw new IllegalStateException(
                                "answer lost after commit");
                    }
                    answer.put("delivery", delivery(deliveryId, "sending"));
                    Map<String, Object> reply = new LinkedHashMap<>();
                    reply.put("text", replies.get(deliveryId));
                    reply.put("replyContext", Map.of("parent", "<a@b>"));
                    answer.put("reply", reply);
                    // The funnel hands out only the segments still unsent,
                    // filtering on the committed record's receipt field and
                    // returning each segment's stored segmentId. The chain's
                    // segment state is that record here, kept current by both
                    // the receipt path and the mirror, so a receipted segment
                    // is never re-handled to the adapter.
                    // 共通処理はコミット済みレコードの受領欄で絞り、未送信のセグメントだけを、保存済み
                    // segmentId とともに渡す。ここでの配送列のセグメント状態はこのレコードで、受領処理と反映
                    // 処理の両方が更新するため、受領済みのものをアダプターに渡し直すことはない。
                    List<Map<String, Object>> claimedSegments = new ArrayList<>();
                    for (Map<String, Object> segment : chainSegments.getOrDefault(
                            deliveryId, List.of())) {
                        if (segment.get("providerMessageId") != null) {
                            continue;
                        }
                        Map<String, Object> claimed = new LinkedHashMap<>();
                        claimed.put("ordinal", segment.get("ordinal"));
                        claimed.put("segmentId", segment.get("segmentId"));
                        claimed.put("text", replies.get(deliveryId));
                        claimedSegments.add(claimed);
                    }
                    answer.put("segments", claimedSegments);
                }
                case "segment_receipt" -> {
                    int ordinal = ((Number) body.get("ordinal")).intValue();
                    // Keep the id the adapter reported, not one derived from
                    // the ordinal: the committed record carries this value.
                    // 通し番号から導出せずアダプターが報告した ID を保持する。コミット済み本体が記録するのは
                    // この値である。
                    Object reportedId = body.get("providerMessageId");
                    if (reportedId != null) {
                        setSegmentReceipt(deliveryId, ordinal,
                                String.valueOf(reportedId));
                    }
                    // The threshold reads the same committed segment state the
                    // claim filter and the delivery view read, not a log of
                    // receipt calls, so a mirror-committed receipt counts too.
                    // An absent chain is not "every segment receipted".
                    // 確定の基準は受領呼び出しのログでなく、処理権のフィルターや配送表示と同じコミット済み
                    // セグメント状態から読む。反映側でコミットされた受領記録も数える。配送列がない場合に、
                    // 全セグメントが受領済みと判定してはならない。
                    List<Map<String, Object>> chain = chainSegments.getOrDefault(
                            deliveryId, List.of());
                    boolean complete = !chain.isEmpty() && chain.stream()
                            .allMatch(segment ->
                                    segment.get("providerMessageId") != null);
                    String state = complete ? "delivered" : "partial";
                    deliveryStates.put(deliveryId, state);
                    projection.deliveryState(sessionId, deliveryId, state);
                    if (loseReceiptAnswerOnce) {
                        loseReceiptAnswerOnce = false;
                        throw new IllegalStateException(
                                "answer lost after commit");
                    }
                    answer.put("delivery", delivery(deliveryId, state));
                }
                case "settle_delivery" -> {
                    String outcome = String.valueOf(body.get("outcome"));
                    String current = deliveryStates.get(deliveryId);
                    requireDeliveryStep(current, outcome);
                    deliveryStates.put(deliveryId, outcome);
                    projection.deliveryState(sessionId, deliveryId, outcome);
                    answer.put("delivery", delivery(deliveryId, outcome));
                }
                case "cancel_delivery" -> {
                    String current = deliveryStates.get(deliveryId);
                    requireDeliveryStep(current, "cancelled");
                    deliveryStates.put(deliveryId, "cancelled");
                    projection.deliveryState(sessionId, deliveryId, "cancelled");
                    answer.put("delivery", delivery(deliveryId, "cancelled"));
                }
                case "resend_delivery" -> {
                    String resent = deliveryId + ":r1";
                    List<Map<String, Object>> carried;
                    if (chainSegments.containsKey(resent)) {
                        // A replayed resend converges on the chain already
                        // opened, rather than committing its record twice.
                        // 再送の再実行は、すでに開いた配送列に同期し、同じレコードを二重にコミットしない。
                        carried = chainSegments.get(resent);
                    } else {
                        // The funnel carries only the unreceipted segments,
                        // keeps each carried segmentId, and renumbers densely
                        // from 0.
                        // 共通処理は未受領のセグメントだけを引き継ぐ。各 segmentId を保持し、通し番号は 0
                        // から隙間なく振り直す。
                        carried = new ArrayList<>();
                        int dense = 0;
                        for (Map<String, Object> segment : chainSegments.getOrDefault(
                                deliveryId, List.of())) {
                            if (segment.get("providerMessageId") != null) {
                                continue;
                            }
                            Map<String, Object> carry = new LinkedHashMap<>();
                            carry.put("ordinal", dense++);
                            carry.put("segmentId", segment.get("segmentId"));
                            carry.put("providerMessageId", null);
                            carried.add(carry);
                        }
                        // The funnel refuses to resend a chain with nothing
                        // unsent (channelDeliveryResendable) as a deterministic
                        // 409 channel_operation_conflict, not a retryable
                        // failure: an adapter must not retry a chain that can
                        // never be resent. Answer the same shape so the service
                        // translates it, instead of dereferencing an empty list.
                        // 未送信分のない配送列の再送を、共通処理は channelDeliveryResendable の判定により確定的
                        // な 409 channel_operation_conflict で拒否する。アダプターが決して再送できない配送列を再
                        // 試行しないようにする。ここでも同じ形式で応答し、サービスが空リストを参照せず拒否を変換
                        // できるようにする。
                        if (carried.isEmpty()) {
                            throw harnessError(409,
                                    "{\"code\":\"channel_operation_conflict\"}");
                        }
                        deliveryStates.put(resent, "planned");
                        replies.put(resent, replies.get(deliveryId));
                        chainSegments.put(resent, carried);
                        // Commit the resent chain's record so the claim sweep
                        // can hand it back, as the funnel's plan commit does.
                        // 共通経路の計画コミットと同じように再送配送列のレコードをコミットし、処理権の走査がその
                        // 列を再び渡せるようにする。
                        projection.commitDelivery(sessionId, resent, carried);
                    }
                    answer.put("delivery",
                            delivery(resent, deliveryStates.get(resent), carried));
                    answer.put("possibleDuplicate", true);
                }
                default -> throw new IllegalArgumentException(kind);
            }
            return answer;
        }

        /** The delivery line is a two-language contract: refuse a step the
         * real successor table forbids, not only a terminal freeze — the
         * latter alone would let planned -> rejected through and hide the
         *
         * 配送行は 2 言語にまたがる契約であり、終端の固定だけでなく、実際の後続状態表が禁じている遷移も
         * 拒否する。終端だけを検査すると planned から rejected が通り、再取り込みのループを隠して
         * しまう。同一状態の再生は共通処理と同じく何もしない。
         * re-import loop. A same-state replay is a no-op, as in the funnel. */
        private void requireDeliveryStep(String current, String target) {
            if (current == null || current.equals(target)) {
                return;
            }
            java.util.List<String> allowed = ManagedExtensionRecords.TRANSITIONS
                    .get("delivery").get(current);
            if (allowed == null || !allowed.contains(target)) {
                throw new IllegalStateException("Channel delivery line " + target
                        + " does not match its run and segment receipts");
            }
        }

        private Map<String, Object> delivery(String deliveryId, String state) {
            return delivery(deliveryId, state,
                    chainSegments.getOrDefault(deliveryId, List.of()));
        }

        private Map<String, Object> delivery(String deliveryId, String state,
                List<Map<String, Object>> segments) {
            Map<String, Object> delivery = new LinkedHashMap<>();
            delivery.put("deliveryId", deliveryId);
            delivery.put("routeId", "chrt-" + "e".repeat(64));
            delivery.put("routeRevision", 1L);
            delivery.put("sourceTurnId", "turn");
            delivery.put("state", state);
            delivery.put("cancelRequested", false);
            List<Map<String, Object>> rendered = new ArrayList<>();
            for (Map<String, Object> segment : segments) {
                Map<String, Object> copy = new LinkedHashMap<>();
                copy.put("ordinal", segment.get("ordinal"));
                copy.put("segmentId", segment.get("segmentId"));
                copy.put("providerMessageId", segment.get("providerMessageId"));
                rendered.add(copy);
            }
            delivery.put("segments", rendered);
            return delivery;
        }

        void setSegmentReceipt(String deliveryId, int ordinal,
                String providerMessageId) {
            for (Map<String, Object> segment : chainSegments.getOrDefault(
                    deliveryId, List.of())) {
                if (((Number) segment.get("ordinal")).intValue() == ordinal) {
                    segment.put("providerMessageId", providerMessageId);
                    return;
                }
            }
        }

        String segmentReceiptId(String deliveryId, int ordinal) {
            for (Map<String, Object> segment : chainSegments.getOrDefault(
                    deliveryId, List.of())) {
                if (((Number) segment.get("ordinal")).intValue() == ordinal) {
                    return (String) segment.get("providerMessageId");
                }
            }
            return null;
        }
    }

    /** A segment ledger that fails one receipt write, to inject the crash
     *
     * 受領記録の書き込みを 1 回失敗させるセグメント台帳を使い、レコードのコミット後、台帳の書き込み
     * 前に停止する状況を作る。
     * window between the record commit and the ledger write. */
    private static final class FailingSegments implements ChannelSegmentRepository {
        private final ChannelSegmentRepository delegate;
        boolean failNextReceipt;

        FailingSegments(ChannelSegmentRepository delegate) {
            this.delegate = delegate;
        }

        @Override
        public void plan(String tenantId, String channelInstanceId,
                String deliveryId, List<SegmentLedger> segments) {
            delegate.plan(tenantId, channelInstanceId, deliveryId, segments);
        }

        @Override
        public boolean receipt(String tenantId, String channelInstanceId,
                String deliveryId, int ordinal, String providerReceipt) {
            if (failNextReceipt) {
                failNextReceipt = false;
                throw new IllegalStateException("segment receipt write failed");
            }
            return delegate.receipt(tenantId, channelInstanceId, deliveryId,
                    ordinal, providerReceipt);
        }

        @Override
        public List<SegmentLedger> list(String tenantId, String channelInstanceId,
                String deliveryId) {
            return delegate.list(tenantId, channelInstanceId, deliveryId);
        }

        @Override
        public Map<String, List<SegmentLedger>> listByDelivery(String tenantId,
                String channelInstanceId, List<String> deliveryIds) {
            return delegate.listByDelivery(tenantId, channelInstanceId, deliveryIds);
        }
    }
}
