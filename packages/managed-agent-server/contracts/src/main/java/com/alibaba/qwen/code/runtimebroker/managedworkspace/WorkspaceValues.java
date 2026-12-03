package com.alibaba.qwen.code.runtimebroker.managedworkspace;

import com.alibaba.qwen.code.runtimebroker.BrokerValues;

import java.util.regex.Pattern;

// 【補足】このファイルの役割: Workspace 関連の値（ID、テナント ID、actor、表示名、参照文字列、正の整数）の
// 入力検証ヘルパー集。requireXxx() は不正なら IllegalArgumentException を投げ、正しければ値をそのまま返すので、
// コンストラクタ内で「this.x = requireXxx(x, "x")」のように代入と検証を一行で書ける。
// 主な呼び出し元: WorkspaceRecord / ContextBinding / WorkspaceActor のコンストラクタ、WorkspaceRelativePath.normalize()。
public final class WorkspaceValues {
    public static final int MAXIMUM_TEXT_CODE_POINTS = 512;
    private static final int MAXIMUM_ACTOR_UTF16_UNITS = 36;

    private static final Pattern IDENTIFIER = Pattern.compile(
            "[A-Za-z0-9._:-]{1,128}");

    private WorkspaceValues() {
    }

    public static boolean isIdentifier(String value) {
        return value != null && IDENTIFIER.matcher(value).matches();
    }

    public static boolean isTenantIdentifier(String value) {
        return BrokerValues.isTenantId(value);
    }

    public static String requireIdentifier(String value, String name) {
        if (!isIdentifier(value)) {
            throw new IllegalArgumentException(name
                    + " must match [A-Za-z0-9._:-]{1,128}");
        }
        return value;
    }

    static String requireTenantIdentifier(String value, String name) {
        return BrokerValues.requireTenantId(value, name);
    }

    /**
     * An actor identity stored in a VARCHAR(36) column. MySQL counts code
     * points and H2 counts UTF-16 units, so the UTF-16 length bounds both.
     * PAD SPACE collations fold trailing spaces, so two distinct actors would
     * compare equal; the boundary refuses them rather than relying on the
     * column to preserve exactness.
     *
     * 日本語
     * VARCHAR(36) 列に保存される actor の識別子。MySQL はコードポイント数で、H2 は UTF-16 単位数で長さを数えるため、
     * UTF-16 長で上限を課せば両方の制約を満たせる（UTF-16 長 ≥ コードポイント数）。
     * PAD SPACE 照合順序（collation）では末尾空白が無視されるので、"bob" と "bob " という別の actor が等しいと
     * 判定されてしまう。列が厳密さを保つことには頼らず、境界（この検証）で末尾空白を拒否する。
     */
    static String requireActor(String value, String name) {
        String actor = requireText(value, name);
        if (actor.length() > MAXIMUM_ACTOR_UTF16_UNITS
                || Character.isWhitespace(
                        actor.codePointBefore(actor.length()))) {
            throw new IllegalArgumentException(name + " must be 1 to "
                    + MAXIMUM_ACTOR_UTF16_UNITS
                    + " characters without trailing spaces");
        }
        return actor;
    }

    // 【補足】0x21（'!'）〜0x7E（'~'）の印字可能 ASCII のみを許可（空白 0x20 も不可）。
    // storageId や policyRef / configRef のような機械用の参照文字列に使う。
    public static String requirePrintableAscii(String value, String name,
            int maximumLength) {
        boolean valid = value != null && !value.isEmpty()
                && value.length() <= maximumLength;
        for (int index = 0; valid && index < value.length(); index++) {
            char character = value.charAt(index);
            valid = character >= 0x21 && character <= 0x7E;
        }
        if (!valid) {
            throw new IllegalArgumentException(name + " must be 1 to "
                    + maximumLength + " printable ASCII characters");
        }
        return value;
    }

    public static String requireText(String value, String name) {
        if (value == null || !isWellFormed(value) || hasControl(value)) {
            throw new IllegalArgumentException(name
                    + " must be well-formed text without control characters");
        }
        int codePoints = value.codePointCount(0, value.length());
        if (codePoints < 1 || codePoints > MAXIMUM_TEXT_CODE_POINTS) {
            throw new IllegalArgumentException(name + " must be 1 to "
                    + MAXIMUM_TEXT_CODE_POINTS + " characters");
        }
        return value;
    }

    public static long requirePositive(long value, String name) {
        if (value < 1) {
            throw new IllegalArgumentException(name + " must be positive");
        }
        return value;
    }

    // 【補足】Java の String は UTF-16 なので、上位サロゲート（high surrogate）と下位サロゲート（low surrogate）が
    // 正しくペアになっているかを確認する。孤立したサロゲートがあると UTF-8 に変換できず、
    // ダイジェスト計算や DB 保存で TypeScript 側と結果が食い違うため、ここで弾く。
    public static boolean isWellFormed(String value) {
        int index = 0;
        while (index < value.length()) {
            char character = value.charAt(index);
            if (Character.isHighSurrogate(character)) {
                if (index + 1 == value.length()
                        || !Character.isLowSurrogate(value.charAt(index + 1))) {
                    return false;
                }
                index += 2;
            } else if (Character.isLowSurrogate(character)) {
                return false;
            } else {
                index++;
            }
        }
        return true;
    }

    // Unicode category Cc: C0 controls, DEL and C1 controls.
    // Unicode カテゴリ Cc（C0 制御文字、DEL、C1 制御文字）を含むかどうか。
    public static boolean hasControl(String value) {
        return value.codePoints().anyMatch(Character::isISOControl);
    }
}
