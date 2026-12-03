package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ChannelDeliveryRepository.ChannelDelivery;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ChannelStoreSupport;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;

import java.nio.charset.StandardCharsets;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: 外部チャネル（Slack などの連携先）へのメッセージ配送に関するストアを、
// 統合スキーマ（共通テーブル ma_delivery を delivery_kind で使い分ける）上で検証する。
// - JdbcChannelDeliveryRepository: 配送アウトボックス（outbox。送るべきメッセージの台帳）の状態遷移
//   planned → sending → delivered / unknown を管理する。
// - JdbcChannelInstanceStore: ディスパッチャーがどの配送を処理中か（claim, 処理権）の台帳など。
// 両者は ma_delivery の同じ行（delivery_kind='CHANNEL'）を共有するので、互いの更新や他種別の行
// （SESSION_MESSAGE）と混ざらないことが重要。
class ConsolidatedChannelStoreTest {
    private ConsolidatedStoreFixture fixture;
    private JdbcTemplate jdbc;
    private JdbcChannelDeliveryRepository deliveries;
    private JdbcChannelInstanceStore instances;

    @BeforeEach
    void initialize() {
        fixture = ConsolidatedStoreFixture.open("channel");
        var source = fixture.source();
        ManagedSchema.initialize(source);
        jdbc = new JdbcTemplate(source);
        deliveries = new JdbcChannelDeliveryRepository(jdbc);
        instances = new JdbcChannelInstanceStore(jdbc);
    }

    @AfterEach
    void closeFixture() {
        if (fixture != null) {
            fixture.close();
        }
    }

    // 【補足】手順:
    // 1. 配送を作成 → まだ claim は無い。claim でセッションを紐付け、同じセッションでの再 claim は冪等、
    //    別セッションからの claim は IllegalStateException。
    // 2. touchClaim（処理継続の合図）で claim_generation が 1 → 2 に進む（フェンシング用の世代）。
    // 3. 状態遷移 planned → sending も同じ行に反映される。
    // 4. 同じ delivery_id を持つ別種別（SESSION_MESSAGE）の行を足しても、期限切れ claim 検索・チャネル別一覧は
    //    CHANNEL の 1 件しか返さない。
    @Test
    void transportAndClaimShareOneFencedRowAndIgnoreOtherDeliveryKinds() {
        deliveries.findOrCreate(planned("channel"));
        assertThat(instances.findClaim("tenant", "channel", "delivery")).isEmpty();
        assertThat(instances.claim("tenant", "channel", "delivery", "session").sessionId())
                .isEqualTo("session");
        instances.claim("tenant", "channel", "delivery", "session");
        assertThatThrownBy(() -> instances.claim("tenant", "channel", "delivery", "another"))
                .isInstanceOf(IllegalStateException.class);
        assertThat(jdbc.queryForObject("SELECT claim_generation FROM ma_delivery", Long.class)).isEqualTo(1);
        instances.touchClaim("tenant", "channel", "delivery");
        assertThat(jdbc.queryForObject("SELECT claim_generation FROM ma_delivery", Long.class)).isEqualTo(2);
        assertThat(deliveries.transition("tenant", "channel", "delivery", "planned", "sending", null).state())
                .isEqualTo("sending");
        jdbc.update("UPDATE ma_delivery SET claimed_at = 1 WHERE delivery_kind = 'CHANNEL'");
        jdbc.update("INSERT INTO ma_delivery (delivery_kind,tenant_id,delivery_id,source_session_id,"
                + "source_scope_id,payload_json,transport_state,reception_state,consumption_state,claimed_at,"
                + "gmt_create,gmt_modified) VALUES ('SESSION_MESSAGE','tenant','delivery','session',"
                + "'session','{}','sending','PENDING','PENDING',1,0,0)");
        assertThat(instances.findExpiredClaims(2, 100)).hasSize(1);
        assertThat(deliveries.listByChannel("tenant", "channel", null, 100).deliveries()).hasSize(1);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_delivery WHERE delivery_kind = 'CHANNEL'", Long.class))
                .isEqualTo(1);
    }

    // 【補足】(1) チャネル ID は完全一致で扱う（"channel" と末尾空白付き "channel " は別物、大文字の "CHANNEL"
    // でも見つからない）。(2) 結果不明 unknown から sending へ戻す（＝再送）ことは禁止。二重投稿を防ぐため。
    // (3) unknown → delivered では連携先の受領情報（provider receipt。改行や引用符を含んでもそのまま保存）を記録し、
    // 同じ受領情報での再遷移は冪等に成功、別の受領情報では null（拒否）。
    @Test
    void preservesExactChannelIdentityAndProviderReceiptsWithoutRetryingUnknown() {
        deliveries.findOrCreate(planned("channel"));
        deliveries.findOrCreate(planned("channel "));
        assertThat(deliveries.listByChannel("tenant", "channel", null, 100).deliveries()).hasSize(1);
        assertThat(deliveries.listByChannel("tenant", "channel ", null, 100).deliveries()).hasSize(1);
        assertThat(deliveries.find("tenant", "CHANNEL", "delivery")).isEmpty();
        deliveries.transition("tenant", "channel", "delivery", "planned", "sending", null);
        deliveries.transition("tenant", "channel", "delivery", "sending", "unknown", null);
        assertThatThrownBy(() -> deliveries.transition("tenant", "channel", "delivery", "unknown", "sending", null))
                .isInstanceOf(IllegalArgumentException.class);
        String receipt = "provider:\n\"message\"";
        assertThat(deliveries.transition("tenant", "channel", "delivery", "unknown", "delivered", receipt)
                .providerReceipt()).isEqualTo(receipt);
        assertThat(deliveries.transition("tenant", "channel", "delivery", "unknown", "delivered", receipt)
                .providerReceipt()).isEqualTo(receipt);
        assertThat(deliveries.transition("tenant", "channel", "delivery", "unknown", "delivered", "another"))
                .isNull();
    }

    // 【補足】同じ resource_id を別セッションが使っていても、読み出しは指定セッションのものだけを返す
    // （他セッションのデータ漏えい防止）。
    @Test
    void privateResourceLookupCannotCrossSessionsThatReuseAnIdentity() {
        resource("first", "first-body");
        resource("second", "second-body");
        assertThat(instances.readResource("tenant", "first", "resource")).isEqualTo("first-body");
        assertThat(instances.readResource("tenant", "second", "resource")).isEqualTo("second-body");
        assertThat(instances.readResource("tenant", "missing", "resource")).isNull();
    }

    private void resource(String session, String body) {
        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
        jdbc.update("INSERT INTO ma_resource (tenant_id,session_id,resource_id,kind,schema_version,byte_length,sha256,storage_kind,inline_bytes,state,gmt_create) VALUES ('tenant',?,'resource','domain',1,?,?, 'MYSQL_INLINE',?,'REFERENCED'," + ManagedSchemaTime.SQL_NOW + ")",
                session, bytes.length,
                ChannelStoreSupport.sha256(body), bytes);
    }

    private static ChannelDelivery planned(String channel) {
        return new ChannelDelivery("tenant", channel, "delivery", "segment", 0, "planned", null, 0, 0, 1);
    }
}
