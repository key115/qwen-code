package com.alibaba.qwen.code.managedagent.api;

import ch.qos.logback.classic.Level;
import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;
import com.alibaba.qwen.code.managedagent.config.InternalSurfaceConfiguration.RoutingFilter;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationStorageException;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.slf4j.LoggerFactory;
import org.springframework.core.MethodParameter;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.converter.HttpMessageNotReadableException;
import org.springframework.mock.http.MockHttpInputMessage;
import org.springframework.mock.web.MockFilterChain;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.validation.BeanPropertyBindingResult;
import org.springframework.validation.FieldError;
import org.springframework.validation.ObjectError;
import org.springframework.web.HttpMediaTypeNotSupportedException;
import org.springframework.web.HttpRequestMethodNotSupportedException;
import org.springframework.web.bind.MethodArgumentNotValidException;
import org.springframework.web.bind.MissingRequestHeaderException;
import org.springframework.web.bind.MissingServletRequestParameterException;
import org.springframework.web.bind.ServletRequestBindingException;
import org.springframework.web.method.annotation.MethodArgumentTypeMismatchException;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.function.Consumer;

import static org.assertj.core.api.Assertions.assertThat;

// 【補足】このファイルの役割: api/ApiExceptionHandler（Spring の @RestControllerAdvice 相当の共通例外ハンドラー）のテスト。
// コントローラーで発生した例外を HTTP ステータスとエラー JSON（{"error":{"code":...,"message":...}}）に変換する処理と、
// 内部 API（/internal/...）で要求を拒否したときに出す WARN ログの内容を検証する。
// セキュリティ上の重要点: レスポンスやログに、リクエスト本文の値・バックエンドの詳細（SECRET 相当）を漏らさないこと。
// ログの検証は Logback の ListAppender をロガーに一時的に追加して出力イベントを捕まえる方式（下の logged() 参照）。
// ハンドラーのメソッド（objectStore/api/runtime/invalid... 等）は Spring を起動せず直接呼び出してテストしている。
class ApiExceptionHandlerTest {
    // 【補足】漏れてはいけない値の目印。レスポンスやログにこの文字列が現れないことを各テストで確認する。
    private static final String SECRET = "sk_live_PRIVATE_BODY_VALUE";
    // 【補足】スタックトレースのフレームを組み立てる際に使う、アプリケーション側の契約クラスの完全修飾名。
    private static final String CONTRACT =
            "com.alibaba.qwen.code.managedagent.contracts.persistence.ToolPublicationContract";

    // 【補足】オブジェクトストレージのアクセス拒否（ACCESS_DENIED）は 403 と専用コードで返し、
    // 原因例外のメッセージ（プロバイダー内部の診断情報）を本文に含めないことを検証する。
    @Test
    void reportsStorageAccessDeniedAsDefiniteRejectionWithoutProviderDetails() {
        var denied = new ToolPublicationStorageException(ToolPublicationStorageException.Reason.ACCESS_DENIED,
                new IllegalStateException("private backend diagnostics"));
        var response = new ApiExceptionHandler().objectStore(denied,
                new MockHttpServletRequest(), new MockHttpServletResponse());
        assertThat(response.getStatusCode()).isEqualTo(HttpStatus.FORBIDDEN);
        assertThat(errorCode(response.getBody())).isEqualTo("managed_tool_publication_storage_denied");
        assertThat(response.getBody().toString()).doesNotContain("private backend diagnostics");
    }

    // 【補足】それ以外のストレージ障害（FAILURE）は汎用の 500 internal_error のままにし、詳細を隠すことを検証する。
    @Test
    void storageFailuresKeepTheGenericPublicResponse() {
        var failure = new ToolPublicationStorageException(ToolPublicationStorageException.Reason.FAILURE,
                new IllegalStateException("private backend diagnostics"));
        var response = new ApiExceptionHandler().objectStore(failure,
                new MockHttpServletRequest(), new MockHttpServletResponse());
        assertThat(response.getStatusCode()).isEqualTo(HttpStatus.INTERNAL_SERVER_ERROR);
        assertThat(errorCode(response.getBody())).isEqualTo("internal_error");
        assertThat(response.getBody().toString()).doesNotContain("private backend diagnostics");
    }

    // 【補足】レスポンスがすでにコミット済み（SSE 等のストリーム送信を開始済み）の場合、ハンドラーは null を返して
    // 何も書き込まないことを検証する。途中まで送ったストリームにエラー JSON を混ぜると、クライアント側の解析が壊れるため。
    @Test
    void leavesAStartedStreamAlone() {
        MockHttpServletResponse response = new MockHttpServletResponse();
        response.setCommitted(true);

        assertThat(new ApiExceptionHandler().api(new ManagedAgentException(
                404, "session_not_found", "gone"),
                new MockHttpServletRequest(), response)).isNull();
        assertThat(new ApiExceptionHandler().runtime(new RuntimeBrokerException(
                409, "workspace_unavailable", "Maintenance", false),
                new MockHttpServletRequest(), response)).isNull();
        assertThat(response.getContentAsByteArray()).isEmpty();
    }

    // 【補足】未対応の HTTP メソッドには 405 と、許可されたメソッドを列挙した Allow ヘッダーを返すこと（HTTP 仕様どおり）を検証する。
    @Test
    void answersMethodDispatchErrorsWith405AndTheAllowHeader() {
        var response = new ApiExceptionHandler().methodNotSupported(
                new HttpRequestMethodNotSupportedException("POST",
                        List.of("GET", "PATCH")),
                new MockHttpServletRequest(), new MockHttpServletResponse());

        assertThat(response.getStatusCode())
                .isEqualTo(HttpStatus.METHOD_NOT_ALLOWED);
        assertThat(response.getHeaders().getFirst(HttpHeaders.ALLOW))
                .isEqualTo("GET, PATCH");
        assertThat(errorCode(response.getBody()))
                .isEqualTo("method_not_allowed");
    }

    // 【補足】未対応の Content-Type（例: text/plain）には 415 を返すことを検証する。
    @Test
    void answersContentTypeDispatchErrorsWith415() {
        var response = new ApiExceptionHandler().mediaTypeNotSupported(
                new HttpMediaTypeNotSupportedException(MediaType.TEXT_PLAIN,
                        List.of(MediaType.APPLICATION_JSON)),
                new MockHttpServletRequest(), new MockHttpServletResponse());

        assertThat(response.getStatusCode())
                .isEqualTo(HttpStatus.UNSUPPORTED_MEDIA_TYPE);
        assertThat(errorCode(response.getBody()))
                .isEqualTo("unsupported_media_type");
    }

    // 【補足】クエリパラメーターの型変換失敗（"abc" を int に）では、どのパラメーター（'limit'）が悪いかをメッセージに含めることを検証する。
    // MethodParameter を作るために、下部のダミーメソッド sampleEndpoint(int) をリフレクションで参照している。
    @Test
    void namesTheOffendingParameterOnTypeMismatch() throws Exception {
        MethodParameter parameter = new MethodParameter(
                ApiExceptionHandlerTest.class.getDeclaredMethod(
                        "sampleEndpoint", int.class), 0);
        var response = new ApiExceptionHandler().invalidParameter(
                new MethodArgumentTypeMismatchException("abc", int.class,
                        "limit", parameter, null),
                new MockHttpServletRequest(), new MockHttpServletResponse());

        assertThat(response.getStatusCode()).isEqualTo(HttpStatus.BAD_REQUEST);
        assertThat(response.getBody()).containsKey("error");
        assertThat(errorMessage(response.getBody())).contains("'limit'");
    }

    // 【補足】必須パラメーターの欠落でも、欠けたパラメーター名をメッセージに含めることを検証する。
    @Test
    void namesTheMissingParameterOnBindingFailure() {
        var response = new ApiExceptionHandler().invalidParameter(
                new MissingServletRequestParameterException("workspaceId",
                        "String"),
                new MockHttpServletRequest(), new MockHttpServletResponse());

        assertThat(response.getStatusCode()).isEqualTo(HttpStatus.BAD_REQUEST);
        assertThat(errorMessage(response.getBody()))
                .contains("'workspaceId'");
    }

    // 【補足】IllegalArgumentException は本文の不正とは限らないため、「本文が不正」という固定文言で返さないことを検証する。
    @Test
    void doesNotBlameTheBodyForAnIllegalArgument() {
        var response = new ApiExceptionHandler().invalidArgument(
                new IllegalArgumentException("boom"),
                new MockHttpServletRequest(), new MockHttpServletResponse());

        assertThat(response.getStatusCode()).isEqualTo(HttpStatus.BAD_REQUEST);
        assertThat(errorMessage(response.getBody()))
                .isNotEqualTo("The request body is invalid.");
    }

    // 【補足】内部 API で 3 種類の拒否（IllegalArgument / JSON 解析失敗 / Bean Validation 失敗）を起こし、
    // それぞれ WARN で 1 行ずつ、スタックトレースなし・SECRET なしで「メソッド パス (例外名と発生箇所/項目)」が記録されることを検証する。
    // 運用者が「どこで拒否されたか」を追えるようにしつつ、リクエスト内容は記録しないのが狙い。
    @Test
    void logsWhereAnInternalRefusalCameFromWithoutQuotingTheRequest() throws Exception {
        String grants = "/internal/managed-tool-publications/v1/sessions/s/grants";
        String acquire = "/internal/managed-session-store/v1/sessions/s/writers:acquire";
        MethodParameter parameter = sampleParameter();
        var rejected = new BeanPropertyBindingResult(new Object(), "request");
        rejected.addError(fieldError("resources[3].resourceId", "NotBlank"));
        rejected.addError(fieldError("resources[7].resourceId", "NotBlank"));
        rejected.addError(fieldError("attachments[" + SECRET + "].name", "Size"));
        rejected.addError(new ObjectError("request",
                new String[] {"ValidRange.request", "ValidRange"}, null,
                "range must be valid: " + SECRET));

        List<ILoggingEvent> events = logged(handler -> {
            handler.invalidArgument(refuse(), new MockHttpServletRequest("POST", grants),
                    new MockHttpServletResponse());
            handler.invalid(new HttpMessageNotReadableException(
                    "JSON parse error: Unrecognized token '" + SECRET + "'",
                    new MockHttpInputMessage(new byte[0])),
                    new MockHttpServletRequest("POST", acquire), new MockHttpServletResponse());
            handler.invalid(new MethodArgumentNotValidException(parameter, rejected),
                    new MockHttpServletRequest("POST", acquire), new MockHttpServletResponse());
        });

        assertThat(events).hasSize(3).allSatisfy(event -> {
            assertThat(event.getLevel()).isEqualTo(Level.WARN);
            assertThat(event.getThrowableProxy()).isNull();
            assertThat(event.getFormattedMessage()).doesNotContain(SECRET);
        });
        assertThat(events.get(0).getFormattedMessage()).startsWith(
                "Managed Agent refused an internal request: POST " + grants
                        + " (IllegalArgumentException at ApiExceptionHandlerTest.refuse:");
        assertThat(events.get(1).getFormattedMessage()).isEqualTo(
                "Managed Agent refused an internal request: POST " + acquire
                        + " (HttpMessageNotReadableException)");
        // Indices and map keys are dropped, repeats collapse into one entry
        // with its count, the most frequent first and ties in name order,
        // and the total keeps what collapsed.
        // 添字とマップキーを除き、重複は出現回数付きの一項目にまとめる。出現回数の多い順、同数なら名前
        // 順に並べる。合計には集約した分も含める。
        assertThat(events.get(2).getFormattedMessage()).isEqualTo(
                "Managed Agent refused an internal request: POST " + acquire
                        + " (MethodArgumentNotValidException fields"
                        + " resources[].resourceId:NotBlank x2, attachments[].name:Size x1,"
                        + " request:ValidRange x1 (4 errors))");
    }

    // 【補足】1000 件超の検証エラーや 6000 文字超のパスでも、ログ 1 行の長さに上限があることを検証する。
    // 項目は件数の多い順に最大 5 件まで出し、残りは「…」で省略、パスは 256 文字で切って元の長さを併記する。
    // 攻撃者が巨大なリクエストでログを溢れさせる（ログ肥大化）のを防ぐため。
    @Test
    void boundsTheLineWhateverTheRequestHolds() throws Exception {
        MethodParameter parameter = sampleParameter();
        var rejected = new BeanPropertyBindingResult(new Object(), "request");
        for (int field = 7; field >= 1; field--) {
            rejected.addError(fieldError("f" + field, "NotNull"));
        }
        for (int item = 0; item < 1000; item++) {
            rejected.addError(fieldError("items[" + item + "].name", "NotBlank"));
        }
        String longSession = "/internal/managed-session-store/v1/sessions/" + "s".repeat(6000)
                + "/writers:acquire";

        List<ILoggingEvent> events = logged(handler -> {
            handler.invalid(new MethodArgumentNotValidException(parameter, rejected),
                    new MockHttpServletRequest("POST", "/internal/x"), new MockHttpServletResponse());
            handler.invalidArgument(refuse(), new MockHttpServletRequest("POST", longSession),
                    new MockHttpServletResponse());
        });

        // The entry behind most of the errors is kept although its name
        // sorts after the single failures.
        // 最も多くのエラーに対応する項目は、名前順では一度しか出ない項目より後でも結果に残す。
        assertThat(events).hasSize(2);
        assertThat(events.get(0).getFormattedMessage()).endsWith(
                " (MethodArgumentNotValidException fields items[].name:NotBlank x1000,"
                        + " f1:NotNull x1, f2:NotNull x1, f3:NotNull x1, f4:NotNull x1,"
                        + " … (1007 errors))");
        assertThat(events.get(1).getFormattedMessage())
                .contains("POST " + longSession.substring(0, 256) + "… (" + longSession.length()
                        + " chars) (")
                .hasSizeLessThan(1000);
    }

    // 【補足】境界値テスト: 項目 5 件・パス 256 文字ちょうどなら省略記号「…」を付けず、6 件・257 文字で初めて付くことを検証する。
    @Test
    void marksATruncationOnlyPastItsBound() throws Exception {
        MethodParameter parameter = sampleParameter();
        var five = new BeanPropertyBindingResult(new Object(), "request");
        var six = new BeanPropertyBindingResult(new Object(), "request");
        for (int field = 1; field <= 6; field++) {
            if (field <= 5) {
                five.addError(fieldError("f" + field, "NotNull"));
            }
            six.addError(fieldError("f" + field, "NotNull"));
        }
        String atBound = "/internal/" + "s".repeat(256 - "/internal/".length());

        List<ILoggingEvent> events = logged(handler -> {
            handler.invalid(new MethodArgumentNotValidException(parameter, five),
                    new MockHttpServletRequest("POST", "/internal/x"), new MockHttpServletResponse());
            handler.invalid(new MethodArgumentNotValidException(parameter, six),
                    new MockHttpServletRequest("POST", "/internal/x"), new MockHttpServletResponse());
            handler.invalidArgument(refuse(), new MockHttpServletRequest("POST", atBound),
                    new MockHttpServletResponse());
            handler.invalidArgument(refuse(), new MockHttpServletRequest("POST", atBound + "s"),
                    new MockHttpServletResponse());
        });

        assertThat(events).extracting(ILoggingEvent::getFormattedMessage).satisfiesExactly(
                first -> assertThat(first).endsWith(" f5:NotNull x1 (5 errors))"),
                second -> assertThat(second).endsWith(" f5:NotNull x1, … (6 errors))"),
                third -> assertThat(third).contains("POST " + atBound + " (")
                        .doesNotContain("…"),
                fourth -> assertThat(fourth).contains("POST " + atBound + "… (257 chars) ("));
    }

    // 【補足】ヘッダー欠落・型不一致・パラメーター欠落・その他のバインド失敗について、ログにはパラメーター名だけを出し、
    // 値（SECRET）や値を含む例外メッセージは出さないことを検証する。最後の公開パス（/v1/...）はログ対象外なので 4 行になる。
    @Test
    void logsAnInternalBindingFailureByItsParameterNotItsValue() throws Exception {
        String acquire = "/internal/managed-session-store/v1/sessions/s/writers:acquire";
        MethodParameter parameter = sampleParameter();

        List<ILoggingEvent> events = logged(handler -> {
            handler.invalidParameter(new MissingRequestHeaderException(
                    ManagedSessionStoreModels.WRITER_TOKEN_HEADER, parameter),
                    new MockHttpServletRequest("POST", acquire), new MockHttpServletResponse());
            // Declared under a name other than the Java parameter's.
            // Java の引数名とは異なる名前で宣言している。
            handler.invalidParameter(new MethodArgumentTypeMismatchException(SECRET, int.class,
                    "afterRevision", parameter,
                    new NumberFormatException("For input string: " + SECRET)),
                    new MockHttpServletRequest("GET", acquire), new MockHttpServletResponse());
            handler.invalidParameter(new MissingServletRequestParameterException("workspaceId",
                    "String"), new MockHttpServletRequest("GET", acquire),
                    new MockHttpServletResponse());
            handler.invalidParameter(new ServletRequestBindingException(
                    "Unsatisfied parameter conditions: " + SECRET),
                    new MockHttpServletRequest("GET", acquire), new MockHttpServletResponse());
            handler.invalidParameter(new MissingRequestHeaderException(
                    ManagedSessionStoreModels.WRITER_TOKEN_HEADER, parameter),
                    new MockHttpServletRequest("POST", "/v1/agents/sessions"),
                    new MockHttpServletResponse());
        });

        // The controller declares the parameter's name; the value, and the
        // message that would quote it, stay out.
        // コントローラーが宣言したパラメーター名を使う。値や、その値を引用するメッセージは含めない。
        assertThat(events).allSatisfy(event ->
                assertThat(event.getThrowableProxy()).isNull());
        assertThat(events).extracting(ILoggingEvent::getFormattedMessage).containsExactly(
                "Managed Agent refused an internal request: POST " + acquire
                        + " (MissingRequestHeaderException for "
                        + ManagedSessionStoreModels.WRITER_TOKEN_HEADER + ")",
                "Managed Agent refused an internal request: GET " + acquire
                        + " (MethodArgumentTypeMismatchException for afterRevision)",
                "Managed Agent refused an internal request: GET " + acquire
                        + " (MissingServletRequestParameterException for workspaceId)",
                "Managed Agent refused an internal request: GET " + acquire
                        + " (ServletRequestBindingException)");
    }

    // 【補足】ログ対象の判定が、内部リスナー（ポート 4183）のルーター RoutingFilter が内部経路として通すパスの集合と
    // 完全に一致することを検証する。%69（= "i" の URL エンコード）や ;x=1（パスパラメーター）のような表記ゆれも含めて比較する。
    // 判定がずれると、内部経路の拒否がログに残らない／公開経路で余計なログが出る、といった不整合が起きる。
    @Test
    void logsExactlyTheRoutesTheRouterKeepsInternal() throws Exception {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getInternalServer().setPort(4183);
        RoutingFilter router = new RoutingFilter(properties, new ObjectMapper());
        List<String> spellings = List.of(
                "/internal/managed-session-store/v1/sessions/s/writers:acquire",
                "/%69nternal/managed-session-store/v1/sessions/s/writers:acquire",
                "/internal;x=1/managed-tool-publications/v1/sessions/s/grants",
                "/internal", "/internals/x", "/api/internal/x", "/v1/agents/sessions/internal/x");

        List<String> served = new ArrayList<>();
        List<String> logged = new ArrayList<>();
        for (String spelling : spellings) {
            MockHttpServletRequest onInternalListener = new MockHttpServletRequest("POST", spelling);
            onInternalListener.setLocalPort(4183);
            MockFilterChain chain = new MockFilterChain();
            router.doFilter(onInternalListener, new MockHttpServletResponse(), chain);
            if (chain.getRequest() != null) {
                served.add(spelling);
            }
            if (!logged(handler -> handler.invalidArgument(refuse(),
                    new MockHttpServletRequest("POST", spelling),
                    new MockHttpServletResponse())).isEmpty()) {
                logged.add(spelling);
            }
        }

        // What the internal listener serves and what gets a line are one set.
        // 内部リスナーが提供する経路の集合と、ログを 1 行出力する経路の集合は一致する。
        assertThat(logged).isEqualTo(served).containsExactlyElementsOf(spellings.subList(0, 3));
    }

    // 【補足】例外の発生箇所として、JDK や Spring のフレームを除いたアプリケーションのフレームを先頭から 6 件
    // 「<」でつないで記録することを検証する。共通ヘルパー（require）だけでなく呼び出し元の検査箇所まで分かるようにするため。
    // アプリケーションのフレームが無い場合は "at no application frame" となる。
    @Test
    void namesTheFramesFromTheThrowingHelperUpToItsCaller() {
        var nested = new IllegalArgumentException("Invalid identifier: " + SECRET);
        nested.setStackTrace(new StackTraceElement[] {
                frame("java.util.Objects", "requireNonNull", 233),
                frame(CONTRACT, "require", 441),
                frame("org.springframework.web.method.Handler", "invoke", 9),
                frame(CONTRACT, "id", 383),
                frame(CONTRACT, "token", 402),
                frame(CONTRACT, "request", 112),
                frame("com.alibaba.qwen.code.managedagent.persistence.ToolPublicationStore", "reserve", 50),
                frame("com.alibaba.qwen.code.managedagent.api.ToolPublicationController", "grant", 73),
                frame("com.alibaba.qwen.code.managedagent.api.TenantContextFilter", "doFilterInternal", 60),
        });
        var library = new IllegalArgumentException("Invalid UUID string: " + SECRET);
        library.setStackTrace(new StackTraceElement[] {
                frame("java.util.UUID", "fromString", 194),
                frame("org.springframework.web.method.Handler", "invoke", 9),
        });
        String grants = "/internal/managed-tool-publications/v1/sessions/s/grants";

        List<ILoggingEvent> events = logged(handler -> {
            handler.invalidArgument(nested, new MockHttpServletRequest("POST", grants),
                    new MockHttpServletResponse());
            handler.invalidArgument(library, new MockHttpServletRequest("POST", grants),
                    new MockHttpServletResponse());
        });

        // Only application frames count, the first six of them, so the
        // check that called the shared helpers is still on the line.
        // 対象はアプリケーションのフレームのうち先頭の 6 件だけである。共通ヘルパーを呼び出した検査箇所
        // もログの行に残る。
        assertThat(events).extracting(ILoggingEvent::getFormattedMessage).containsExactly(
                "Managed Agent refused an internal request: POST " + grants
                        + " (IllegalArgumentException at ToolPublicationContract.require:441"
                        + " < ToolPublicationContract.id:383 < ToolPublicationContract.token:402"
                        + " < ToolPublicationContract.request:112 < ToolPublicationStore.reserve:50"
                        + " < ToolPublicationController.grant:73)",
                "Managed Agent refused an internal request: POST " + grants
                        + " (IllegalArgumentException at no application frame)");
    }

    // 【補足】内部経路かどうかはルーティング後の（デコード済み）パスで判定するが、ログには生のパスを出すことを検証する。
    // %0A（改行）をデコードして出すとログ行が分割され、ログ偽装（log injection）につながるため、エンコードのまま残す。
    @Test
    void classifiesTheRoutedPathButLogsTheRawOne() {
        List<ILoggingEvent> events = logged(handler -> {
            for (String publicPath : List.of("/v1/agents/sessions",
                    "/v1/agents/sessions/internal/x", "/internals/x")) {
                handler.invalidArgument(refuse(), new MockHttpServletRequest("POST", publicPath),
                        new MockHttpServletResponse());
            }
            handler.invalidArgument(refuse(), new MockHttpServletRequest("POST",
                    "/%69nternal/managed-session-store/v1/sessions/a%0Ab/writers:acquire"),
                    new MockHttpServletResponse());
            handler.invalidArgument(refuse(), new MockHttpServletRequest("POST",
                    "/internal;x=1/managed-session-store/v1/sessions/s/writers:acquire"),
                    new MockHttpServletResponse());
        });

        // Public routes stay silent. Spellings that route to an internal
        // handler are logged raw, so a %0A stays encoded in the line.
        // 公開ルートではログを出さない。内部ハンドラーに解決されるパスは元の表記で記録するため、%0A
        // はログ行内でもエンコードされたままになる。
        assertThat(events).extracting(ILoggingEvent::getFormattedMessage).satisfiesExactly(
                first -> assertThat(first).contains(
                        "POST /%69nternal/managed-session-store/v1/sessions/a%0Ab/writers:acquire (")
                        .doesNotContain("\n"),
                second -> assertThat(second).contains(
                        "POST /internal;x=1/managed-session-store/v1/sessions/s/writers:acquire ("));
    }

    // 【補足】拒否用の例外を作る補助メソッド。メッセージに SECRET を含めて、ログに漏れないことを確かめる材料にする。
    // スタックトレースにはこのメソッド（ApiExceptionHandlerTest.refuse）がアプリケーションフレームとして載る。
    private static IllegalArgumentException refuse() {
        return new IllegalArgumentException("Committed publication evidence is missing: " + SECRET);
    }

    // The codes a real validation run resolves, most specific first: the
    // first carries the field path with its client-chosen keys, and only the
    // last is the bare constraint.
    // 実際の検証が解決するコードを、具体的なものから順に並べる。先頭はクライアントが選んだキーを含む
    // フィールドパスを持ち、最後のコードだけが制約名そのものになる。
    private static FieldError fieldError(String field, String code) {
        return new FieldError("request", field, SECRET, false,
                new String[] {code + ".request." + field, code + "." + field,
                        code + ".java.lang.String", code},
                null, "rejected: " + SECRET);
    }

    // 【補足】任意のクラス名・メソッド名・行番号でスタックトレースの 1 フレームを作る補助メソッド。
    private static StackTraceElement frame(String type, String method, int line) {
        return new StackTraceElement(type, method, type.substring(type.lastIndexOf('.') + 1)
                + ".java", line);
    }

    // 【補足】Spring の例外コンストラクターが要求する MethodParameter を、ダミーメソッドの第 1 引数から作る。
    private static MethodParameter sampleParameter() throws NoSuchMethodException {
        return new MethodParameter(ApiExceptionHandlerTest.class.getDeclaredMethod(
                "sampleEndpoint", int.class), 0);
    }

    // Only this thread's events: a background thread logging through the
    // same logger cannot change what a case sees.
    // このスレッドのイベントだけを対象にする。同じロガーに出力するバックグラウンドスレッドによって、
    // テストが観測する結果は変わらない。
    private static List<ILoggingEvent> logged(Consumer<ApiExceptionHandler> requests) {
        Logger log = (Logger) LoggerFactory.getLogger(ApiExceptionHandler.class);
        ListAppender<ILoggingEvent> logged = new ListAppender<>();
        logged.start();
        log.addAppender(logged);
        try {
            requests.accept(new ApiExceptionHandler());
        } finally {
            log.detachAppender(logged);
        }
        String thread = Thread.currentThread().getName();
        return logged.list.stream().filter(event -> thread.equals(event.getThreadName())).toList();
    }

    // 【補足】MethodParameter の生成元にするだけのダミーメソッド（実際には呼ばれない）。
    @SuppressWarnings("unused")
    private static void sampleEndpoint(int limit) {
    }

    // 【補足】以下はレスポンス本文 {"error":{"code":..., "message":...}} から値を取り出す補助メソッド。
    private static Object errorCode(Map<String, Object> body) {
        return errorField(body, "code");
    }

    private static String errorMessage(Map<String, Object> body) {
        return (String) errorField(body, "message");
    }

    @SuppressWarnings("unchecked")
    private static Object errorField(Map<String, Object> body, String key) {
        return ((Map<String, Object>) body.get("error")).get(key);
    }
}
