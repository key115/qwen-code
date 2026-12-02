/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Secret scanner for team memory.
 *
 * Team memory is committed to the repository and shared with every
 * collaborator, so credentials must never be written into it. This scans
 * content for high-confidence credential patterns before a write is allowed.
 *
 * Rules are a curated subset of gitleaks (https://github.com/gitleaks/gitleaks,
 * MIT) — only patterns with distinctive prefixes and near-zero false-positive
 * rates. gitleaks uses Go regex; inline `(?i)` / mode groups are not portable
 * to JS, so affected rules are rewritten with explicit character classes.
 *
 * 日本語
 * チームメモリ用のシークレット（機密情報）スキャナー。
 *
 * チームメモリはリポジトリにコミットされ全共同作業者と共有されるので、資格情報（credential）を
 * 決して書き込んではならない。書き込みを許可する前に、内容を確度の高い資格情報パターンで走査する。
 *
 * ルールは gitleaks（https://github.com/gitleaks/gitleaks、MIT ライセンス）から厳選したサブセットで、
 * 特徴的な接頭辞を持ち誤検知率がほぼゼロのパターンだけを採用している。gitleaks は Go の正規表現を
 * 使っており、インラインの `(?i)` やモードグループは JS に移植できないため、該当ルールは明示的な
 * 文字クラスで書き直している。
 *
 * 【補足】このファイルの役割: 文字列に API キーや秘密鍵などが含まれていないかを判定する純粋関数
 * scanForSecrets を提供する。主な呼び出し元:
 *   - ./team-memory-secret-guard.ts（チームメモリへの write/edit をブロック）
 *   - ./channel-memory.ts（チャネルメモリへの保存前チェック）
 *   - packages/cli/src/serve/hosted-memory-session.ts（ホスト型メモリセッションのクエリ検査）
 */

// 【補足】検出ルール 1 件の定義。正規表現は文字列（source）で持ち、初回走査時にまとめてコンパイルする。
interface SecretRule {
  /** gitleaks rule ID (kebab-case), used in labels （gitleaks のルール ID（ケバブケース）。ラベル生成に使う） */
  id: string;
  /** Regex source, compiled lazily on first scan （正規表現のソース文字列。初回スキャン時に遅延コンパイルされる） */
  source: string;
  /** Optional JS regex flags (rules are case-sensitive unless set) （任意の JS 正規表現フラグ。未指定ならルールは大文字小文字を区別する） */
  flags?: string;
}

// 【補足】検出結果。セキュリティ上、一致した秘密の値そのものは含めない（どのルールに当たったかだけ）。
export interface SecretMatch {
  /** Rule ID that matched (e.g. "github-pat") （一致したルール ID（例: "github-pat"）） */
  ruleId: string;
  /** Human-readable label derived from the rule ID （ルール ID から生成した人間向けラベル） */
  label: string;
}

// 【補足】検出ルール一覧。カテゴリ（クラウド / AI API / バージョン管理 / 通信 / 開発ツール / 暗号鍵）ごとに並ぶ。
// 文字列内の `\\b` は TS の文字列エスケープ後に正規表現の `\b`（単語境界）になる。
const SECRET_RULES: readonly SecretRule[] = [
  // Cloud providers
  // （クラウドプロバイダー）
  {
    id: 'aws-access-token',
    // Suffix is base62 ([A-Z0-9]) per gitleaks; base32 [A-Z2-7] missed 0/1/8/9.
    // （gitleaks に合わせ接尾部は base62 系の [A-Z0-9]。base32 の [A-Z2-7] では 0/1/8/9 を取りこぼしていた。）
    source: '\\b((?:A3T[A-Z0-9]|AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{16})\\b',
  },
  {
    id: 'alibaba-cloud-access-key',
    source: '\\b(LTAI[a-zA-Z0-9]{12,20})\\b',
  },
  // A distinctive prefix + a high-entropy length is enough to identify these;
  // no trailing delimiter is required (requiring one missed secrets followed by
  // `.` `,` `)` `}` — common in prose and code samples).
  // （以下は特徴的な接頭辞 + 高エントロピーな長さだけで十分に識別できる。末尾の区切り文字は
  // 要求しない（要求すると、文章やコード例でよくある `.` `,` `)` `}` が直後に続く秘密を見逃していた）。）
  {
    id: 'gcp-api-key',
    source: 'AIza[\\w-]{35}',
  },
  {
    // Google OAuth client secret (GOCSPX- prefix + 24 base64url chars).
    // （Google OAuth クライアントシークレット: GOCSPX- 接頭辞 + base64url 24 文字。）
    id: 'gcp-oauth-client-secret',
    source: 'GOCSPX-[\\w-]{24}',
  },
  {
    id: 'digitalocean-pat',
    source: 'dop_v1_[a-f0-9]{64}',
  },

  // AI APIs
  // （AI 系 API）
  {
    id: 'anthropic-api-key',
    source: 'sk-ant-[a-zA-Z0-9_-]{20,}',
  },
  {
    // New project/service/admin prefixes, the T3BlbkFJ-marker format, and the
    // retired bare `sk-` + 48 base62 chars (archived legacy keys).
    // Both classes around the T3BlbkFJ literal are upper-bounded ({20,512}, like
    // `private-key`): two unbounded {20,} quantifiers around a literal that may
    // be absent backtrack in O(n²) on crafted `sk-…` input (ReDoS). Real keys
    // are far shorter than the bound, so genuine matches are unaffected.
    //
    // 日本語
    // 新しい project/service/admin 接頭辞、T3BlbkFJ マーカー形式、そして廃止済みの
    // 素の `sk-` + base62 48 文字（アーカイブされた旧形式キー）に対応する。
    // T3BlbkFJ リテラル前後の両クラスには上限（{20,512}、`private-key` と同様）を付けている。
    // 存在しないかもしれないリテラルを挟んで上限なしの {20,} を 2 つ並べると、細工された `sk-…`
    // 入力に対して O(n²) のバックトラックが起きる（ReDoS: 正規表現によるサービス拒否）。
    // 実際のキーは上限よりはるかに短いので、本物の一致には影響しない。
    id: 'openai-api-key',
    source:
      'sk-(?:proj|svcacct|admin)-[a-zA-Z0-9_-]{20,}|sk-[a-zA-Z0-9_-]{20,512}T3BlbkFJ[a-zA-Z0-9_-]{20,512}|sk-[a-zA-Z0-9]{48}',
  },
  {
    id: 'huggingface-access-token',
    source: 'hf_[a-zA-Z0-9]{34,}',
  },

  // Version control
  // （バージョン管理サービス）
  { id: 'github-pat', source: 'ghp_[0-9a-zA-Z]{36}' },
  { id: 'github-fine-grained-pat', source: 'github_pat_\\w{82}' },
  { id: 'github-app-token', source: '(?:ghu|ghs)_[0-9a-zA-Z]{36}' },
  { id: 'github-oauth', source: 'gho_[0-9a-zA-Z]{36}' },
  { id: 'gitlab-pat', source: 'glpat-[\\w-]{20}' },

  // Communication
  // （コミュニケーションツール）
  {
    id: 'slack-bot-token',
    // The [b] class avoids embedding a Slack token prefix that vsce flags.
    // （[b] という文字クラスにしているのは、vsce（VS Code 拡張のパッケージャー）が検出して
    // 警告する Slack トークン接頭辞をソース中にそのまま埋め込まないため。）
    source: 'xox[b]-[0-9]{10,13}-[0-9]{10,13}[a-zA-Z0-9-]*',
  },
  {
    id: 'slack-app-token',
    source: 'xapp-\\d-[A-Z0-9]+-\\d+-[a-z0-9]+',
    flags: 'i',
  },
  {
    // SendGrid API key: SG. + 22-char id . + 43-char secret (gitleaks).
    // （SendGrid API キー: SG. + 22 文字の ID + . + 43 文字のシークレット（gitleaks 準拠）。）
    id: 'sendgrid-api-token',
    source: 'SG\\.[\\w-]{22}\\.[\\w-]{43}',
  },

  // Dev tooling
  // （開発ツール）
  { id: 'npm-access-token', source: 'npm_[a-zA-Z0-9]{36}' },
  {
    id: 'stripe-access-token',
    source: '(?:sk|rk)_(?:test|live|prod)_[a-zA-Z0-9]{10,99}',
  },

  // Crypto
  // （暗号鍵）
  // 【補足】PEM 形式の秘密鍵ブロック全体（BEGIN〜END）を検出する。本体長は {64,16384}? で上限付き。
  // 【推測】上限は openai-api-key と同じく ReDoS（過剰なバックトラック）対策。
  {
    id: 'private-key',
    source:
      '-----BEGIN[ A-Z0-9_-]{0,100}PRIVATE KEY(?: BLOCK)?-----[\\s\\S-]{64,16384}?-----END[ A-Z0-9_-]{0,100}PRIVATE KEY(?: BLOCK)?-----',
    flags: 'i',
  },
];

// 【補足】コンパイル済み正規表現のキャッシュ（モジュールスコープの遅延初期化シングルトン）。
// `??=` で null のときだけ生成する。g フラグを付けていないので test() が lastIndex 状態を持たず、
// 使い回しても安全。
let compiledRules: Array<{ id: string; re: RegExp }> | null = null;

function getCompiledRules(): Array<{ id: string; re: RegExp }> {
  compiledRules ??= SECRET_RULES.map((r) => ({
    id: r.id,
    re: new RegExp(r.source, r.flags),
  }));
  return compiledRules;
}

// 【補足】ラベル生成時に単純な先頭大文字化では表せない語（略語・固有名詞）の表記対応表。
const LABEL_SPECIAL_CASE: Record<string, string> = {
  aws: 'AWS',
  gcp: 'GCP',
  api: 'API',
  pat: 'PAT',
  oauth: 'OAuth',
  npm: 'NPM',
  github: 'GitHub',
  gitlab: 'GitLab',
  openai: 'OpenAI',
  digitalocean: 'DigitalOcean',
  huggingface: 'HuggingFace',
  alibaba: 'Alibaba',
  sendgrid: 'SendGrid',
};

/** Convert a kebab-case rule ID to a readable label (e.g. "github-pat" → "GitHub PAT"). （ケバブケースのルール ID を読みやすいラベルに変換する（例: "github-pat" → "GitHub PAT"）。） */
function ruleIdToLabel(ruleId: string): string {
  return ruleId
    .split('-')
    .map(
      (part) =>
        LABEL_SPECIAL_CASE[part] ??
        part.charAt(0).toUpperCase() + part.slice(1),
    )
    .join(' ');
}

/**
 * Scan content for credential patterns. Returns one match per rule that fired
 * (deduplicated by rule ID). The matched value is never returned — only which
 * rule fired — so secret values are never logged or surfaced.
 *
 * 日本語
 * 内容を資格情報パターンで走査する。発火したルールごとに 1 件の一致を返す（ルール ID で重複排除）。
 * 一致した値そのものは決して返さず、どのルールが発火したかだけを返すので、秘密の値がログに
 * 出たり表示されたりすることはない。
 *
 * 【補足】ルールごとに 1 回 test() するだけなので、同じルールの複数一致は 1 件にまとまる。
 * 戻り値が空配列なら「秘密は見つからなかった」。呼び出し側は `.length > 0` で判定する。
 */
export function scanForSecrets(content: string): SecretMatch[] {
  const matches: SecretMatch[] = [];
  for (const rule of getCompiledRules()) {
    if (rule.re.test(content)) {
      matches.push({ ruleId: rule.id, label: ruleIdToLabel(rule.id) });
    }
  }
  return matches;
}
