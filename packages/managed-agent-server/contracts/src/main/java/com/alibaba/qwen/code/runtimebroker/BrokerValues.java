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

public final class BrokerValues {
    private static final int MAXIMUM_ID_LENGTH = 512;
    private static final Pattern PATH_SAFE_ID = Pattern.compile(
            "[A-Za-z0-9._-]{1," + MAXIMUM_ID_LENGTH + "}");
    private static final Pattern TENANT_ID = Pattern.compile(
            "[A-Za-z0-9._:-]{1,36}");
    private static final int MAXIMUM_DECIMAL_SCALE = 2048;
    // The JDBC codec's reader (fastjson2 2.0.65) refuses a number literal
    // with more digits than this, whatever its scale.
    private static final int MAXIMUM_NUMBER_DIGITS = 10_000;
    private static final BigInteger MAXIMUM_INTEGER_EXCLUSIVE =
            BigInteger.TEN.pow(MAXIMUM_NUMBER_DIGITS);

    private BrokerValues() {
    }

    public static String requireId(String value, String name) {
        if (value == null || value.isEmpty()
                || value.length() > MAXIMUM_ID_LENGTH
                || value.indexOf('\0') >= 0) {
            throw new IllegalArgumentException(name
                    + " must be a bounded non-empty string");
        }
        return value;
    }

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
     */
    public static String requireWorkspaceId(String value, String name) {
        String id = requireId(value, name);
        if (!isWellFormed(id) || id.endsWith(" ")) {
            throw new IllegalArgumentException(name
                    + " must be 1-512 well-formed characters without trailing spaces");
        }
        return id;
    }

    /** A logical storage identity stored in a VARCHAR(256) column. */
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

    private static boolean isWellFormed(String value) {
        return value.codePoints().noneMatch(point ->
                point >= Character.MIN_SURROGATE
                        && point <= Character.MAX_SURROGATE);
    }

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
