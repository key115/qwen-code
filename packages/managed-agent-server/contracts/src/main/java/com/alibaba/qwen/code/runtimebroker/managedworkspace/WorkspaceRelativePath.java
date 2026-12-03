package com.alibaba.qwen.code.runtimebroker.managedworkspace;

/**
 * Lexical rule and normal form for a Session's working directory relative to
 * its Workspace root. The rule never touches the filesystem: the Runtime still
 * verifies existence, realpath containment and symlinks before tools run.
 *
 * 日本語
 * Session の作業ディレクトリ（Workspace ルートからの相対パス）についての字句（lexical）ルールと正規形。
 * このルールはファイルシステムに一切触れない。ツール実行前の存在確認、realpath がルート内に収まるかの確認、
 * シンボリックリンクの検査は Runtime 側が別途行う。
 *
 * 【補足】このファイルの役割: 利用者が指定した cwdRelative を「文字列としてだけ」検証・正規化する。
 * ここで ".." や絶対パス、Windows のドライブ指定（C:）を弾くことで、Workspace 外へのパストラバーサル
 * （path traversal）をまず入口で防ぐ。ただし symlink 経由の脱出は文字列だけでは防げないので、
 * 最終防衛は Runtime 側の実ファイルシステム検査に任せる二段構えになっている。
 * 呼び出し元: WorkspaceSelection.explicit()、ContextBinding のコンストラクタ（正規形かの確認）。
 */
public final class WorkspaceRelativePath {
    public static final String ROOT = ".";

    private static final int MAXIMUM_CODE_POINTS = 1024;

    private WorkspaceRelativePath() {
    }

    /**
     * Returns the normal form of {@code value}. Empty and {@code .} segments
     * are dropped and nothing else changes: spaces, case and non-ASCII
     * characters are kept, with no Unicode normalization or percent-decoding.
     *
     * 日本語
     * {@code value} の正規形を返す。空セグメントと {@code .} セグメントを取り除くだけで、それ以外は変えない。
     * 空白・大文字小文字・非 ASCII 文字はそのまま残し、Unicode 正規化やパーセントデコードも行わない。
     * 【補足】具体例: "a//./b/" → "a/b"、"./" → "."（ROOT）、"../x" → invalid_cwd、"/etc" → invalid_cwd。
     *
     * @throws WorkspaceException {@code invalid_cwd} when the value is not a
     *     well-formed relative path of 1 to 1024 code points, contains a
     *     control character, a backslash, a leading {@code /} or a {@code ..}
     *     segment, or when its normal form starts with a drive prefix
     *     （1〜1024 コードポイントの正しい相対パスでない、制御文字・バックスラッシュ・先頭の {@code /}・
     *     {@code ..} セグメントを含む、または正規形がドライブ接頭辞で始まる場合に {@code invalid_cwd}）
     */
    public static String normalize(String value) {
        if (value == null) {
            throw new IllegalArgumentException("cwdRelative is required");
        }
        if (!WorkspaceValues.isWellFormed(value)) {
            throw WorkspaceException.invalidCwd();
        }
        int codePoints = value.codePointCount(0, value.length());
        if (codePoints < 1 || codePoints > MAXIMUM_CODE_POINTS
                || WorkspaceValues.hasControl(value)
                || value.indexOf('\\') >= 0
                || value.startsWith("/")) {
            throw WorkspaceException.invalidCwd();
        }
        // 【補足】split("/", -1) の -1 は末尾の空文字列も捨てずに残す指定（Java の split は既定で末尾の空要素を捨てる）。
        // 空セグメントと "." は読み飛ばし、".." は即エラーにして、残ったセグメントを "/" で連結し直す。
        StringBuilder normalized = new StringBuilder(value.length());
        for (String segment : value.split("/", -1)) {
            if (segment.equals("..")) {
                throw WorkspaceException.invalidCwd();
            }
            if (segment.isEmpty() || segment.equals(ROOT)) {
                continue;
            }
            if (normalized.length() > 0) {
                normalized.append('/');
            }
            normalized.append(segment);
        }
        // Checked on the normal form: dropping a leading "." segment would
        // otherwise turn ./C:x into the drive path C:x.
        // 正規形に対して検査する。先頭の "." セグメントを取り除くと、./C:x がドライブパス C:x に
        // 変わってしまうため（元の文字列で検査すると見逃す）。
        if (hasDrivePrefix(normalized)) {
            throw WorkspaceException.invalidCwd();
        }
        return normalized.length() == 0 ? ROOT : normalized.toString();
    }

    private static boolean hasDrivePrefix(CharSequence value) {
        if (value.length() < 2 || value.charAt(1) != ':') {
            return false;
        }
        char first = value.charAt(0);
        return (first >= 'A' && first <= 'Z') || (first >= 'a' && first <= 'z');
    }
}
