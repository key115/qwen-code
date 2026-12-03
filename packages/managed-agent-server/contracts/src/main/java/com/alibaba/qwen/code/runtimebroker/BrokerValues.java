package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.fastjson2.JSON;

import java.math.BigDecimal;
import java.math.BigInteger;
import java.net.URI;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Pattern;

// 【補足】このファイルの役割: Runtime Broker 全体で使う「値の検証・変換」ユーティリティ（static メソッドのみ）。
// 主な用途:
// 1. require*Id 系: 各種 ID を受け付ける前に、長さ・文字種・末尾空白などを検査し、不正なら IllegalArgumentException
//    （RuntimeScope, RuntimeLease, ToolExecutionRecord などのコンストラクタから呼ばれる）
// 2. immutableMap / sameJsonMap: JSON 由来の Map を不変コピーにする／数値型の違いを無視して比較する
// 3. exactInteger / exactLong: JSON 数値が「厳密な整数」かを判定する
// 背景知識:
// - 「PAD SPACE 照合順序（collation）」: MySQL 等の VARCHAR 比較では末尾の空白を無視するため、"abc" と "abc " が
//   同じ値とみなされる。別々の ID が DB 上で衝突しないよう、末尾空白付きの ID はここで拒否している。
// - 「well-formed（正しい UTF-16）」: Java の String は UTF-16 で、ペアになっていないサロゲート文字（壊れた文字）を
//   含み得る。JSON 出力時に '?' に化けて別の ID と同じになるのを防ぐため、これも拒否している。
// - 各 VARCHAR(n) の長さ上限は DB スキーマのカラム定義に合わせている（超過で INSERT が失敗するのを事前に防ぐ）。
public final class BrokerValues {
    private static final int MAXIMUM_ID_LENGTH = 512;
    private static final Pattern PATH_SAFE_ID = Pattern.compile(
            "[A-Za-z0-9._-]{1," + MAXIMUM_ID_LENGTH + "}");
    private static final Pattern TENANT_ID = Pattern.compile(
            "[A-Za-z0-9._:-]{1,36}");
    private static final int MAXIMUM_DECIMAL_SCALE = 2048;
    // The JDBC codec's reader (fastjson2 2.0.65) refuses a number literal
    // with more digits than this, whatever its scale.
    // 日本語: JDBC コーデックの読み取り側（fastjson2 2.0.65）は、スケールに関係なく、これより桁数の多い数値リテラルを拒否する。
    private static final int MAXIMUM_NUMBER_DIGITS = 10_000;
    private static final BigInteger MAXIMUM_INTEGER_EXCLUSIVE =
            BigInteger.TEN.pow(MAXIMUM_NUMBER_DIGITS);

    private BrokerValues() {
    }

    // 【補足】最も基本的な ID 検査: null でも空でもなく、512 文字以下で、NUL 文字を含まないこと。検査を通れば値をそのまま返す。
    public static String requireId(String value, String name) {
        if (value == null || value.isEmpty()
                || value.length() > MAXIMUM_ID_LENGTH
                || value.indexOf('\0') >= 0) {
            throw new IllegalArgumentException(name
                    + " must be a bounded non-empty string");
        }
        return value;
    }

    // 【補足】テナント ID は英数字と . _ : - だけの 1〜36 文字（UUID が収まる長さ）。
    public static boolean isTenantId(String value) {
        return value != null && TENANT_ID.matcher(value).matches();
    }

    public static String requireTenantId(String value, String name) {
        if (!isTenantId(value)) {
            throw new IllegalArgumentException(name
                    + " must match [A-Za-z0-9._:-]{1,36}");
        }
        return value;
    }

    // 【補足】バインディング ID: 1〜128 文字、正しい UTF-16、末尾空白なし。以下の require* も同じ形の検査で、上限文字数だけが違う。
    public static String requireBindingId(String value, String name) {
        String id = requireId(value, name);
        if (!isWellFormed(id) || id.length() > 128 || id.endsWith(" ")) {
            throw new IllegalArgumentException(name
                    + " must be 1-128 well-formed characters without trailing spaces");
        }
        return id;
    }

    /**
     * An operation identity stored in a VARCHAR(128) column. PAD SPACE
     * collations fold trailing spaces, so two distinct ids would compare
     * equal; the boundary refuses them rather than relying on the column to
     * preserve exactness.
     *
     * 日本語
     * VARCHAR(128) カラムに保存する操作の識別子。PAD SPACE 照合順序は末尾の空白を無視するため、異なる 2 つの ID が
     * 等しいと判定されてしまう。カラムが厳密さを保つことに頼らず、この境界（入口）で拒否する。
     */
    public static String requireOperationId(String value, String name) {
        String id = requireId(value, name);
        if (!isWellFormed(id) || id.length() > 128 || id.endsWith(" ")) {
            throw new IllegalArgumentException(name
                    + " must be 1-128 well-formed characters without trailing spaces");
        }
        return id;
    }

    /**
     * A child-run identity stored in a VARCHAR(256) column (record_id,
     * child_run_id, execution_call_id, CHILD_RESULT delivery_id). The union
     * mint is {@code hostedPromptKey(<=64) + ":" + callId(<=128)}, so 256
     * covers it with headroom. PAD SPACE collations fold trailing spaces, so
     * two distinct ids would compare equal; the boundary refuses them rather
     * than relying on the column to preserve exactness.
     *
     * 日本語
     * VARCHAR(256) カラム（record_id、child_run_id、execution_call_id、CHILD_RESULT の delivery_id）に保存する
     * 子実行（child run）の識別子。生成される最大の形は {@code hostedPromptKey(<=64) + ":" + callId(<=128)} なので、
     * 256 あれば余裕を持って収まる。末尾空白は PAD SPACE 照合順序で無視されるため、この境界で拒否する。
     */
    public static String requireChildRunId(String value, String name) {
        String id = requireId(value, name);
        if (!isWellFormed(id) || id.length() > 256 || id.endsWith(" ")) {
            throw new IllegalArgumentException(name
                    + " must be 1-256 well-formed characters without trailing spaces");
        }
        return id;
    }

    /**
     * A raw model tool-call identity stored in a VARCHAR(128) column
     * (tool_call_id). Known providers mint far shorter ids; 128 is the
     * converged contract bound. PAD SPACE collations fold trailing spaces, so
     * two distinct ids would compare equal; the boundary refuses them rather
     * than relying on the column to preserve exactness.
     *
     * 日本語
     * VARCHAR(128) カラム（tool_call_id）に保存する、モデル（LLM）が発行した生のツール呼び出し ID。既知のプロバイダーが
     * 発行する ID はずっと短く、128 は合意済みの契約上の上限。末尾空白は PAD SPACE 照合順序で無視されるため、この境界で拒否する。
     */
    public static String requireToolCallId(String value, String name) {
        String id = requireId(value, name);
        if (!isWellFormed(id) || id.length() > 128 || id.endsWith(" ")) {
            throw new IllegalArgumentException(name
                    + " must be 1-128 well-formed characters without trailing spaces");
        }
        return id;
    }

    /**
     * A Runtime instance or lease identity stored in a VARCHAR(128) column
     * (runtime_instance_id, runtime_lease_id). Dynamic placements mint the
     * binding id (<=128) or a UUID(36); static operator slugs are shorter.
     * PAD SPACE collations fold trailing spaces, so two distinct ids would
     * compare equal; the boundary refuses them rather than relying on the
     * column to preserve exactness.
     *
     * 日本語
     * VARCHAR(128) カラム（runtime_instance_id、runtime_lease_id）に保存する Runtime インスタンスまたはリースの識別子。
     * 動的な配置ではバインディング ID（128 以下）か UUID（36 文字）を発行し、静的な運用者指定の名前はそれより短い。
     * 末尾空白は PAD SPACE 照合順序で無視されるため、この境界で拒否する。
     */
    public static String requireRuntimeIdentity(String value, String name) {
        String id = requireId(value, name);
        if (!isWellFormed(id) || id.length() > 128 || id.endsWith(" ")) {
            throw new IllegalArgumentException(name
                    + " must be 1-128 well-formed characters without trailing spaces");
        }
        return id;
    }

    /**
     * An originating Harness Session identity stored in a VARCHAR(64) column
     * (ma_runtime_session.harness_session_id, ma_tool_execution.harness_session_id,
     * ma_session_head.harness_session_id). MySQL counts code points and H2 counts
     * UTF-16 units, so the UTF-16 length bounds both. PAD SPACE collations fold
     * trailing spaces, so the boundary refuses them rather than relying on the
     * column to preserve exactness.
     *
     * 日本語
     * VARCHAR(64) カラム（ma_runtime_session / ma_tool_execution / ma_session_head の harness_session_id）に保存する、
     * 発生元の Harness Session の識別子。MySQL はコードポイント単位、H2 は UTF-16 単位で長さを数えるので、
     * UTF-16 の長さで制限すれば両方の上限を満たす。末尾空白は PAD SPACE 照合順序で無視されるため、この境界で拒否する。
     */
    public static String requireHarnessSessionId(String value, String name) {
        String id = requireId(value, name);
        if (!isWellFormed(id) || id.length() > 64 || id.endsWith(" ")) {
            throw new IllegalArgumentException(name
                    + " must be 1-64 well-formed characters without trailing spaces");
        }
        return id;
    }

    /**
     * A Runtime execution Session identity stored in a VARCHAR(128) column
     * (ma_runtime_session.runtime_session_id, ma_tool_execution.runtime_session_id,
     * ma_storage_owner.runtime_session_id). PAD SPACE collations fold trailing
     * spaces, so the boundary refuses them rather than relying on the column to
     * preserve exactness.
     *
     * 日本語
     * VARCHAR(128) カラム（ma_runtime_session / ma_tool_execution / ma_storage_owner の runtime_session_id）に保存する
     * Runtime 実行 Session の識別子。末尾空白は PAD SPACE 照合順序で無視されるため、この境界で拒否する。
     */
    public static String requireRuntimeSessionId(String value, String name) {
        String id = requireId(value, name);
        if (!isWellFormed(id) || id.length() > 128 || id.endsWith(" ")) {
            throw new IllegalArgumentException(name
                    + " must be 1-128 well-formed characters without trailing spaces");
        }
        return id;
    }

    /**
     * An idempotency key stored in a VARCHAR(128) column. Unicode is allowed
     * (queue keys are not forced to ASCII); PAD SPACE collations fold trailing
     * spaces, so two distinct keys would compare equal and the boundary refuses
     * them rather than relying on the column to preserve exactness.
     *
     * 日本語
     * VARCHAR(128) カラムに保存する冪等キー。Unicode も許可する（キューのキーを ASCII に強制しない）。
     * 末尾空白は PAD SPACE 照合順序で無視され、異なる 2 つのキーが等しいと判定されるため、この境界で拒否する。
     */
    public static String requireIdempotencyKey(String value, String name) {
        String id = requireId(value, name);
        if (!isWellFormed(id) || id.length() > 128 || id.endsWith(" ")) {
            throw new IllegalArgumentException(name
                    + " must be 1-128 well-formed characters without trailing spaces");
        }
        return id;
    }

    /**
     * A Workspace identity stored in a VARCHAR column. PAD SPACE collations
     * fold trailing spaces, so two distinct ids would compare equal; the
     * boundary refuses them rather than relying on the column to preserve
     * exactness. The 512 budget is the global {@link #requireId} bound that
     * RuntimeScope and automation still admit.
     *
     * 日本語
     * VARCHAR カラムに保存するワークスペースの識別子。末尾空白は PAD SPACE 照合順序で無視されるため、この境界で拒否する。
     * 上限 512 は、RuntimeScope や automation が今も受け付けている全体共通の {@link #requireId} の上限である。
     */
    public static String requireWorkspaceId(String value, String name) {
        String id = requireId(value, name);
        if (!isWellFormed(id) || id.endsWith(" ")) {
            throw new IllegalArgumentException(name
                    + " must be 1-512 well-formed characters without trailing spaces");
        }
        return id;
    }

    /** A logical storage identity stored in a VARCHAR(256) column. （VARCHAR(256) カラムに保存する論理ストレージの識別子） */
    public static String requireStorageId(String value, String name) {
        String id = requireId(value, name);
        if (!isWellFormed(id) || id.length() > 256 || id.endsWith(" ")) {
            throw new IllegalArgumentException(name
                    + " must be 1-256 well-formed characters without trailing spaces");
        }
        return id;
    }

    /**
     * A short identity stored in a VARCHAR(64) column (agent, schedule,
     * message, pack, lease, query, memory-store, receipt, prompt, turn,
     * event, boot and epoch ids). PAD SPACE collations fold trailing spaces,
     * so two distinct ids would compare equal; the boundary refuses them
     * rather than relying on the column to preserve exactness.
     *
     * 日本語
     * VARCHAR(64) カラムに保存する短い識別子（agent、schedule、message、pack、lease、query、memory-store、receipt、
     * prompt、turn、event、boot、epoch の各 ID）。末尾空白は PAD SPACE 照合順序で無視されるため、この境界で拒否する。
     */
    public static String requireShortId(String value, String name) {
        String id = requireId(value, name);
        if (!isWellFormed(id) || id.length() > 64 || id.endsWith(" ")) {
            throw new IllegalArgumentException(name
                    + " must be 1-64 well-formed characters without trailing spaces");
        }
        return id;
    }

    /**
     * A Harness pool instance identity stored in a VARCHAR(128) column
     * (harness_instance_id, claim_instance_id). The pool endpoint boundary
     * admits exactly this charset; PAD SPACE collations fold trailing
     * spaces, so the column boundary refuses anything outside it rather
     * than letting two instances compare equal.
     *
     * 日本語
     * VARCHAR(128) カラム（harness_instance_id、claim_instance_id）に保存する Harness プールのインスタンス識別子。
     * プールのエンドポイント側の境界もちょうどこの文字種だけを受け付ける。PAD SPACE 照合順序で 2 つのインスタンスが
     * 等しいと判定されないよう、カラムの境界でこの文字種以外を拒否する。
     */
    public static String requireInstanceId(String value, String name) {
        if (value == null || !value.matches("[A-Za-z0-9._:-]{1,128}")) {
            throw new IllegalArgumentException(name
                    + " must match [A-Za-z0-9._:-]{1,128}");
        }
        return value;
    }

    /**
     * A worker claim identity stored in a VARCHAR(128) column (claim,
     * dispatch, lease, builder and operation owners). Production owners are
     * ASCII prefix+UUID mints; an externally supplied owner must stay
     * bounded, well-formed and free of trailing spaces so a PAD SPACE fold
     * can never release another holder's claim.
     *
     * 日本語
     * VARCHAR(128) カラムに保存するワーカーの claim 識別子（claim / dispatch / lease / builder / operation の各 owner）。
     * 本番の owner は ASCII の接頭辞＋UUID で発行される。外部から渡される owner も、長さ上限内・正しい UTF-16・
     * 末尾空白なしでなければならない。そうしないと PAD SPACE による同一視で、他の保持者の claim を解放できてしまう。
     */
    public static String requireWorkerOwner(String value, String name) {
        String id = requireId(value, name);
        if (!isWellFormed(id) || id.length() > 128 || id.endsWith(" ")) {
            throw new IllegalArgumentException(name
                    + " must be 1-128 well-formed characters without trailing spaces");
        }
        return id;
    }

    /**
     * An id the worker admits on its provider envelope, where it becomes a
     * file name: ASCII letters, digits, {@code .}, {@code _} and {@code -},
     * never {@code .} and never containing {@code ..}. The Broker releases
     * every Runtime Session through that envelope, so an id the worker would
     * refuse must not be acquired.
     *
     * 日本語
     * ワーカーがプロバイダーのエンベロープで受け付ける ID。ワーカー側ではファイル名になるため、ASCII 英数字と
     * {@code .}・{@code _}・{@code -} だけで構成し、{@code .} 単独や {@code ..} を含むものは不可（パストラバーサル対策）。
     * Broker はすべての Runtime Session をそのエンベロープ経由で解放するので、ワーカーが拒否するような ID で
     * 確保してはならない（確保できても解放できなくなるため）。
     */
    public static String requirePathSafe(String value, String name) {
        if (value == null || !PATH_SAFE_ID.matcher(value).matches()
                || value.equals(".") || value.contains("..")) {
            throw new IllegalArgumentException(name
                    + " must be 1-512 ASCII letters, digits, '.', '_' or '-',"
                    + " without '..'");
        }
        return value;
    }

    /**
     * Text without an unpaired surrogate: the JSON writer turns one into
     * '?', so two identifiers could reach the Runtime as one.
     *
     * 日本語
     * ペアになっていないサロゲートを含まないテキストであること。JSON 出力はそれを '?' に変換するため、
     * 2 つの異なる識別子が Runtime には同じ 1 つとして届いてしまう可能性がある。
     */
    public static String requireWellFormed(String value, String name) {
        if (!isWellFormed(value)) {
            throw new IllegalArgumentException(name
                    + " must be well-formed text");
        }
        return value;
    }

    /**
     * Whether a value is JSON (maps with string keys, lists, strings,
     * numbers, booleans and null) whose strings and keys are all well-formed
     * text, for the same reason as {@link #requireWellFormed}: a tool input
     * would reach the Runtime, and run, with '?' in place of an unpaired
     * surrogate. Anything else, such as an array or a set the writer would
     * also serialize, answers false.
     *
     * 日本語
     * 値が JSON（文字列キーの Map、List、文字列、数値、真偽値、null）であり、その中の文字列とキーがすべて正しい
     * テキストであるか。理由は {@link #requireWellFormed} と同じで、ツール入力がペアのないサロゲートを '?' に置き換えた
     * まま Runtime に届いて実行されてしまうため。それ以外（JSON 出力器が配列や Set もシリアライズできるとしても）は false。
     * 【補足】Map / List を再帰的にたどって検査する。
     */
    public static boolean isWellFormedJson(Object value) {
        if (value instanceof String text) {
            return isWellFormed(text);
        }
        if (value instanceof Map<?, ?> map) {
            for (Map.Entry<?, ?> entry : map.entrySet()) {
                if (!(entry.getKey() instanceof String key)
                        || !isWellFormed(key)
                        || !isWellFormedJson(entry.getValue())) {
                    return false;
                }
            }
            return true;
        }
        if (value instanceof List<?> list) {
            for (Object item : list) {
                if (!isWellFormedJson(item)) {
                    return false;
                }
            }
            return true;
        }
        return value == null || value instanceof Number
                || value instanceof Boolean;
    }

    // 【補足】コードポイント単位で見て、サロゲート範囲（U+D800〜U+DFFF）の値が残っていないか確認する。
    // 正しいサロゲートペアは 1 つのコードポイントに結合されるので、残っているのはペアになっていないものだけ。
    private static boolean isWellFormed(String value) {
        return value.codePoints().noneMatch(point ->
                point >= Character.MIN_SURROGATE
                        && point <= Character.MAX_SURROGATE);
    }

    // 【補足】URI が HTTP(S) の「オリジン」であることを要求する: scheme は http/https、ホストあり、
    // ユーザー情報・クエリ・フラグメントなし、パスは空か "/" のみ。戻り値はパスを "/" に正規化したもの。
    public static URI requireOrigin(URI value, String name) {
        if (value == null
                || (!("http".equalsIgnoreCase(value.getScheme()))
                        && !("https".equalsIgnoreCase(value.getScheme())))
                || value.getHost() == null
                || value.getUserInfo() != null
                || value.getQuery() != null
                || value.getFragment() != null
                || !(value.getPath().isEmpty()
                        || "/".equals(value.getPath()))) {
            throw new IllegalArgumentException(name
                    + " must be an HTTP(S) origin");
        }
        return value.resolve("/");
    }

    /**
     * The exact integer a parsed JSON number denotes, of any magnitude, or
     * null. A parsed Double or Float may be rounded and a Short or Byte
     * wrapped, as with 40000000000000001E-16 or 65540S, so neither counts.
     * Under the default parse an integer written with a non-zero exponent,
     * such as 40e-1, can arrive as a Double and is then rejected too. A
     * cursor is validated exactly but never narrowed to a long.
     *
     * 日本語
     * 解析済みの JSON 数値が厳密に表す任意の大きさの整数を返す。該当しない場合は null。
     * 40000000000000001E-16 や 65540S のように Double または Float では丸められ、
     * Short または Byte では桁あふれで値が変わりうるため、いずれも受理しない。既定の解析では、40e-1 のようにゼロ以外の
     * 指数で書いた整数も Double になることがあり、その場合も拒否する。カーソルの値は厳密に検証するが、long に狭めない。
     */
    public static BigDecimal exactInteger(Object value) {
        if (value instanceof Integer || value instanceof Long) {
            return BigDecimal.valueOf(((Number) value).longValue());
        }
        if (value instanceof BigInteger integer) {
            return new BigDecimal(integer);
        }
        if (value instanceof BigDecimal decimal
                && decimal.stripTrailingZeros().scale() <= 0) {
            return decimal;
        }
        return null;
    }

    /**
     * The exact long a parsed JSON integer denotes, or null: an
     * {@link #exactInteger(Object) exact integer} that fits in a long.
     *
     * 日本語
     * 解析済みの JSON 整数が表す厳密な long 値。
     * {@link #exactInteger(Object) exact integer} が long に収まらなければ null。
     */
    public static Long exactLong(Object value) {
        BigDecimal integer = exactInteger(value);
        if (integer == null) {
            return null;
        }
        try {
            return integer.longValueExact();
        } catch (ArithmeticException exception) {
            // A value beyond a long is not an exact long.
            //
            // 日本語
            // long の範囲を超える値は、long で厳密には表現できない。
            return null;
        }
    }

    // 【補足】JSON 由来の Map を、ネストした Map / List まで含めて深くコピーし、変更不可にして返す。
    // 同時に、キーが文字列であること、数値が有限で桁数・スケールが上限内であること、
    // 値が JSON として扱える不変な型だけであることを検査する（下の immutableValue）。
    // レコードに保存した後で呼び出し元が元の Map を書き換えても、レコード側に影響しないようにするため。
    public static Map<String, Object> immutableMap(Map<String, ?> source) {
        Map<String, Object> copy = new LinkedHashMap<>();
        for (Map.Entry<?, ?> entry : source.entrySet()) {
            if (!(entry.getKey() instanceof String key)) {
                throw new IllegalArgumentException(
                        "map key must be a string");
            }
            copy.put(key, immutableValue(entry.getValue()));
        }
        return Collections.unmodifiableMap(copy);
    }

    private static Object immutableValue(Object value) {
        if (value instanceof Map) {
            @SuppressWarnings("unchecked")
            Map<String, ?> nested = (Map<String, ?>) value;
            return immutableMap(nested);
        }
        if (value instanceof List) {
            List<?> source = (List<?>) value;
            List<Object> copy = new ArrayList<>(source.size());
            for (Object item : source) {
                copy.add(immutableValue(item));
            }
            return Collections.unmodifiableList(copy);
        }
        if (value instanceof Number number && !isJsonFinite(number)) {
            throw new IllegalArgumentException(
                    "JSON number must be finite");
        }
        // The JDBC codec writes BigDecimal in plain form, so the digit
        // count grows with the scale's magnitude on both sides: a scale
        // of -N persists as an N-digit integer literal that the same
        // codec then refuses to read back.
        //
        // 日本語
        // JDBC コーデックは BigDecimal を指数なしの
        // 形式で書き込むため、スケールが正負どちらに大きくなっても
        // 桁数が増える。スケールが -N のときは N 桁の整数リテラルと
        // して保存され、同じコーデックが読み戻す際に拒否しうる。
        if (value instanceof BigDecimal decimal
                && (decimal.scale() > MAXIMUM_DECIMAL_SCALE
                        || decimal.scale() < -MAXIMUM_DECIMAL_SCALE)) {
            throw new IllegalArgumentException(
                    "JSON number scale must be within ±"
                            + MAXIMUM_DECIMAL_SCALE);
        }
        // Precision grows the plain form too, so the scale bound alone does
        // not keep a persisted literal inside the reader's digit budget.
        //
        // 日本語
        // 精度が高い場合も指数なしの表記は長くなるため、スケールの制限だけでは
        // 保存するリテラルが読み取り側の桁数上限に収まるとは限らない。
        if ((value instanceof BigDecimal decimal
                        && plainDigits(decimal) > MAXIMUM_NUMBER_DIGITS)
                || (value instanceof BigInteger integer
                        && integer.abs().compareTo(
                                MAXIMUM_INTEGER_EXCLUSIVE) >= 0)) {
            throw new IllegalArgumentException(
                    "JSON number must have at most "
                            + MAXIMUM_NUMBER_DIGITS + " digits");
        }
        // Mutable Number subtypes (AtomicLong, adders) would alias caller
        // state into a record, so only immutable JSON scalars pass.
        //
        // 日本語
        // AtomicLong や加算器などの変更可能な Number サブタイプを許すと、
        // 呼び出し元の状態をレコードと共有してしまう。変更不能な JSON のスカラー値だけを許可する。
        if (value == null || value instanceof String || value instanceof Boolean
                || value instanceof Byte || value instanceof Short
                || value instanceof Integer || value instanceof Long
                || value instanceof Float || value instanceof Double
                || value instanceof BigInteger || value instanceof BigDecimal) {
            return value;
        }
        throw new IllegalArgumentException("unsupported JSON value");
    }

    // Digits of the plain form: integer digits plus fraction digits, with a
    // leading zero when the magnitude is below one. Called once the scale
    // is known to be within ±MAXIMUM_DECIMAL_SCALE.
    //
    // 日本語
    // 指数を使わない表記の桁数。整数部と小数部の桁数の合計で、
    // 絶対値が 1 未満なら先頭のゼロを含める。スケールが
    // ±MAXIMUM_DECIMAL_SCALE 以内と分かった後に呼び出す。
    private static long plainDigits(BigDecimal decimal) {
        long precision = decimal.precision();
        long scale = decimal.scale();
        return scale <= 0 ? precision - scale
                : Math.max(precision, scale + 1);
    }

    // JSON has a single number type, but a persistence round-trip picks Java
    // numeric subtypes by magnitude (a written 1L can read back as Integer).
    // Identity comparison therefore canonicalizes numbers by value so a
    // round-tripped payload still matches the caller's own map.
    //
    // 日本語
    // JSON の数値型は 1 つだが、永続化して読み戻すと Java の
    // 数値サブタイプは値の大きさで決まる（1L が Integer と
    // して返る場合など）。保存後に読み戻したペイロードと呼び出し元のマップを
    // 同一視できるように、同一性を比較する際は数値を値に基づいて正規化する。
    public static boolean sameJsonMap(Map<String, Object> first,
            Map<String, Object> second) {
        if (first == second) {
            return true;
        }
        if (first == null || second == null
                || first.size() != second.size()) {
            return false;
        }
        for (Map.Entry<String, Object> entry : first.entrySet()) {
            if (!second.containsKey(entry.getKey())
                    || !sameJsonValue(entry.getValue(),
                            second.get(entry.getKey()))) {
                return false;
            }
        }
        return true;
    }

    private static boolean sameJsonValue(Object first, Object second) {
        if (first == second) {
            return true;
        }
        if (first == null || second == null) {
            return false;
        }
        if (first instanceof Number left && second instanceof Number right) {
            return sameJsonNumber(left, right);
        }
        if (first instanceof Map && second instanceof Map) {
            @SuppressWarnings("unchecked")
            Map<String, Object> left = (Map<String, Object>) first;
            @SuppressWarnings("unchecked")
            Map<String, Object> right = (Map<String, Object>) second;
            return sameJsonMap(left, right);
        }
        if (first instanceof List<?> left && second instanceof List<?> right) {
            if (left.size() != right.size()) {
                return false;
            }
            for (int index = 0; index < left.size(); index++) {
                if (!sameJsonValue(left.get(index), right.get(index))) {
                    return false;
                }
            }
            return true;
        }
        return first.equals(second);
    }

    // 【補足】数値の比較。有限なら、それぞれを JSON 文字列化してから BigDecimal にし、値として比較する
    // （例: Integer 1 と Long 1L と BigDecimal 1.0 は等しい）。NaN / 無限大は equals で比較する。
    private static boolean sameJsonNumber(Number first, Number second) {
        if (!isJsonFinite(first) || !isJsonFinite(second)) {
            return first.equals(second);
        }
        return jsonNumber(first).compareTo(jsonNumber(second)) == 0;
    }

    private static BigDecimal jsonNumber(Number value) {
        return new BigDecimal(JSON.toJSONString(value));
    }

    private static boolean isJsonFinite(Number value) {
        return !(value instanceof Double doubleValue
                && !Double.isFinite(doubleValue))
                && !(value instanceof Float floatValue
                        && !Float.isFinite(floatValue));
    }
}
