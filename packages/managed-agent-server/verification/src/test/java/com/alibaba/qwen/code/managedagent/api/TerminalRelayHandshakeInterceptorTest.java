package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceTerminalRelayService;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.http.server.ServletServerHttpRequest;
import org.springframework.http.server.ServletServerHttpResponse;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;

import java.util.HashMap;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: api/TerminalRelayHandshakeInterceptor（Web ターミナルの WebSocket ハンドシェイク前処理）のテスト。
// ブラウザーは WebSocket で任意のヘッダーを付けられないため、事前に署名付き API で発行した使い切りチケットを
// Sec-WebSocket-Protocol（サブプロトコル）ヘッダーに "bearer 接頭辞 + チケット" として載せて送る。
// インターセプターの beforeHandshake() はチケットを消費・照合し、成功すれば属性にセッション ID・端末 ID・紐付けを入れて
// 後続の TerminalRelayHandler に渡す（true を返すとハンドシェイク続行、false なら拒否）。
// チケット保存先 TerminalTicketStore は H2 インメモリ DB（MySQL 互換モード）で本物を使い、
// 紐付けを返す WorkspaceTerminalRelayService と RuntimeBindingRecord は Mockito の mock にしている。
/**
 * The upgrade's only authentication is the single-use ticket: the interceptor
 * must consume it once, re-check that it names this URL's Session and
 * terminal, and re-read the binding it names, refusing every other shape.
 *
 * アップグレードの認証手段は使い切りチケットだけである。インターセプターはチケットを一度だけ消費
 * し、この URL の Session と端末を示すことを再確認し、指定されたバインディングを読み直す。
 * 他の形式はすべて拒否する。
 */
class TerminalRelayHandshakeInterceptorTest {
    private final WorkspaceTerminalRelayService relay = mock(WorkspaceTerminalRelayService.class);
    private final RuntimeBindingRecord binding = mock(RuntimeBindingRecord.class);
    private TerminalTicketStore tickets;
    private TerminalRelayHandshakeInterceptor interceptor;

    // 【補足】各テストの前に、テストごとに一意な名前の H2 インメモリ DB を作ってスキーマを初期化する（テスト間の干渉を防ぐ）。
    // 紐付けは binding-1 / 世代（generation）3 を返すようにスタブする。
    @BeforeEach
    void setUp() {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:terminal-upgrade-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        ManagedSchema.initialize(source);
        tickets = new TerminalTicketStore(new ManagedSchemaJdbcTemplate(source));
        interceptor = new TerminalRelayHandshakeInterceptor(tickets, relay);
        when(binding.getBindingId()).thenReturn("binding-1");
        when(binding.getGeneration()).thenReturn(3L);
        when(relay.terminalBinding("tenant", "session-a")).thenReturn(binding);
    }

    // 【補足】チケットを発行する（本番ではチケット発行 API が行う）。発行時点の紐付け ID と世代も記録される。
    private String mint(String sessionId, String terminalId) {
        return tickets.issue(new TerminalTicketStore.Admission(
                "tenant", sessionId, terminalId, "binding-1", 3L));
    }

    // 【補足】GET の WebSocket アップグレード要求を組み立てて beforeHandshake() を呼ぶ補助メソッド。
    // terminalId はクエリパラメーター、チケットは Sec-WebSocket-Protocol ヘッダーに入れる（null なら付けない）。
    private boolean handshake(String path, String terminalId, String ticket,
            Map<String, Object> attributes, MockHttpServletResponse response) {
        MockHttpServletRequest request = new MockHttpServletRequest("GET", path);
        if (terminalId != null) {
            request.setParameter("terminalId", terminalId);
        }
        if (ticket != null) {
            request.addHeader("Sec-WebSocket-Protocol",
                    "qwen-ws, " + TerminalRelayHandshakeInterceptor.BEARER_SUBPROTOCOL_PREFIX + ticket);
        }
        return interceptor.beforeHandshake(
                new ServletServerHttpRequest(request),
                new ServletServerHttpResponse(response), null, attributes);
    }

    // 【補足】正しいチケットなら true を返し、属性にセッション ID・端末 ID・紐付けが入ることを検証する。
    @Test
    void admitsAValidTicketAndCarriesTheAdmission() {
        String ticket = mint("session-a", "term-1");
        Map<String, Object> attributes = new HashMap<>();
        MockHttpServletResponse response = new MockHttpServletResponse();
        assertThat(handshake("/api/agent/web-shell/v1/sessions/session-a/terminal",
                "term-1", ticket, attributes, response)).isTrue();
        assertThat(attributes.get(TerminalRelayHandshakeInterceptor.SESSION_ATTRIBUTE))
                .isEqualTo("session-a");
        assertThat(attributes.get(TerminalRelayHandshakeInterceptor.TERMINAL_ATTRIBUTE))
                .isEqualTo("term-1");
        assertThat(attributes.get(TerminalRelayHandshakeInterceptor.BINDING_ATTRIBUTE))
                .isSameAs(binding);
    }

    // 【補足】チケット発行後に紐付けの世代が 3 → 4 に変わった（Runtime が入れ替わった）場合、409 で拒否することを検証する。
    @Test
    void refusesWhenTheBindingChangedSinceAdmission() {
        String ticket = mint("session-a", "term-1");
        when(binding.getGeneration()).thenReturn(4L);
        MockHttpServletResponse response = new MockHttpServletResponse();
        assertThat(handshake("/api/agent/web-shell/v1/sessions/session-a/terminal",
                "term-1", ticket, new HashMap<>(), response)).isFalse();
        assertThat(response.getStatus()).isEqualTo(409);
    }

    // 【補足】セッションの Runtime がもう端末を受け付けない（terminalBinding が例外）場合、その例外のステータス 409 で拒否することを検証する。
    @Test
    void refusesWhenTheSessionNoLongerAdmitsATerminal() {
        String ticket = mint("session-a", "term-1");
        when(relay.terminalBinding("tenant", "session-a")).thenThrow(new ManagedAgentException(
                409, "workspace_unavailable", "The Session runtime does not admit a terminal."));
        MockHttpServletResponse response = new MockHttpServletResponse();
        assertThat(handshake("/api/agent/web-shell/v1/sessions/session-a/terminal",
                "term-1", ticket, new HashMap<>(), response)).isFalse();
        assertThat(response.getStatus()).isEqualTo(409);
    }

    // 【補足】存在しないチケット → 401。正しいチケットでも 2 回目の使用（再送 replay）→ 401（使い切りであること）を検証する。
    @Test
    void refusesAnUnknownOrReplayedTicket() {
        Map<String, Object> attributes = new HashMap<>();
        MockHttpServletResponse response = new MockHttpServletResponse();
        assertThat(handshake("/api/agent/web-shell/v1/sessions/session-a/terminal",
                "term-1", "not-a-ticket", attributes, response)).isFalse();
        assertThat(response.getStatus()).isEqualTo(401);

        String ticket = mint("session-a", "term-1");
        assertThat(handshake("/api/agent/web-shell/v1/sessions/session-a/terminal",
                "term-1", ticket, new HashMap<>(), new MockHttpServletResponse())).isTrue();
        MockHttpServletResponse replay = new MockHttpServletResponse();
        assertThat(handshake("/api/agent/web-shell/v1/sessions/session-a/terminal",
                "term-1", ticket, new HashMap<>(), replay)).isFalse();
        assertThat(replay.getStatus()).isEqualTo(401);
    }

    // 【補足】チケットに記録されたセッション/端末と URL のセッション/端末が違えば 401 で拒否することを検証する（チケットの流用防止）。
    @Test
    void refusesATicketNamingAnotherSessionOrTerminal() {
        String ticket = mint("session-a", "term-1");
        MockHttpServletResponse otherSession = new MockHttpServletResponse();
        assertThat(handshake("/api/agent/web-shell/v1/sessions/session-b/terminal",
                "term-1", ticket, new HashMap<>(), otherSession)).isFalse();
        assertThat(otherSession.getStatus()).isEqualTo(401);

        String ticket2 = mint("session-a", "term-1");
        MockHttpServletResponse otherTerminal = new MockHttpServletResponse();
        assertThat(handshake("/api/agent/web-shell/v1/sessions/session-a/terminal",
                "term-2", ticket2, new HashMap<>(), otherTerminal)).isFalse();
        assertThat(otherTerminal.getStatus()).isEqualTo(401);
    }

    // 【補足】terminalId が無い、または "../escape" のようなパストラバーサルを含む値なら 400 で拒否することを検証する。
    @Test
    void refusesAMissingOrUnsafeTerminalId() {
        String ticket = mint("session-a", "term-1");
        MockHttpServletResponse missing = new MockHttpServletResponse();
        assertThat(handshake("/api/agent/web-shell/v1/sessions/session-a/terminal",
                null, ticket, new HashMap<>(), missing)).isFalse();
        assertThat(missing.getStatus()).isEqualTo(400);

        String ticket2 = mint("session-a", "term-1");
        MockHttpServletResponse unsafe = new MockHttpServletResponse();
        assertThat(handshake("/api/agent/web-shell/v1/sessions/session-a/terminal",
                "../escape", ticket2, new HashMap<>(), unsafe)).isFalse();
        assertThat(unsafe.getStatus()).isEqualTo(400);
    }

    // 【補足】/terminal 以外のパスへのアップグレードは 404 で拒否することを検証する。
    @Test
    void refusesANonTerminalPath() {
        String ticket = mint("session-a", "term-1");
        MockHttpServletResponse response = new MockHttpServletResponse();
        assertThat(handshake("/api/agent/web-shell/v1/sessions/session-a/other",
                "term-1", ticket, new HashMap<>(), response)).isFalse();
        assertThat(response.getStatus()).isEqualTo(404);
    }

    // 【補足】チケット（サブプロトコルヘッダー）なしのアップグレードは 401 で拒否することを検証する。
    @Test
    void refusesAnUpgradeWithoutABearerTicket() {
        MockHttpServletResponse response = new MockHttpServletResponse();
        assertThat(handshake("/api/agent/web-shell/v1/sessions/session-a/terminal",
                "term-1", null, new HashMap<>(), response)).isFalse();
        assertThat(response.getStatus()).isEqualTo(401);
    }

    // 【補足】"session-a;v=1" のようなマトリックスパラメーター付きの表記でも、正規化して session-a として受け入れることを検証する。
    @Test
    void admitsAMatrixParameterSpellingOfTheSessionPath() {
        String ticket = mint("session-a", "term-1");
        Map<String, Object> attributes = new HashMap<>();
        MockHttpServletResponse response = new MockHttpServletResponse();
        // The router's normalized path strips matrix parameters, agreeing with
        // the header filters' exemption. A hand-rolled getRequestURI derivation
        // would capture "session-a;v=1", fail the path-safe check and refuse a
        // upgrade the filters exempted.
        // ルーターの正規化済みパスはマトリックスパラメーターを取り除くので、ヘッダーフィルター側の免除判定と一致する。
        // getRequestURI から独自にパスを導出すると "session-a;v=1" を取り込んでしまい、パス安全性チェックに失敗して、
        // フィルターが免除したアップグレードを拒否してしまう。
        assertThat(handshake(
                "/api/agent/web-shell/v1/sessions/session-a;v=1/terminal",
                "term-1", ticket, attributes, response)).isTrue();
        assertThat(attributes.get(TerminalRelayHandshakeInterceptor.SESSION_ATTRIBUTE))
                .isEqualTo("session-a");
    }
}
