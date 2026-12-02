import { describe, it, expect, vi } from 'vitest';
import {
  normalize,
  tokenLimit,
  knownTokenLimit,
  hasExplicitOutputLimit,
  clampOutputTokensToWindow,
  outputClampMargin,
  defaultOutputCeiling,
  reconcileMaxTokens,
  DEFAULT_TOKEN_LIMIT,
  DEFAULT_OUTPUT_TOKEN_LIMIT,
  ESCALATED_MAX_TOKENS,
  MIN_CLAMPED_OUTPUT_TOKENS,
  OUTPUT_TOKEN_CEILING,
} from './tokenLimits.js';

// 【補足】このファイルの役割: tokenLimits.ts のユニットテスト。モデル名から
// 1. normalize(): プロバイダー接頭辞・バリアントタグ・日付/版数/量子化の接尾辞を取り除いた正規化名
// 2. tokenLimit() / knownTokenLimit(): 入力コンテキストウィンドウ（input）と最大出力トークン数（output）
// 3. clampOutputTokensToWindow() / defaultOutputCeiling() / reconcileMaxTokens(): 送信時の max_tokens の決め方
// を検証する。これらの値は llm-chat.ts・baseLlmClient.ts の max_tokens 計算、config.ts のウィンドウ自動検出、
// chatCompressionService.ts の圧縮判定などに使われ、誤るとプロバイダーが「コンテキスト長超過」で拒否したり、
// 応答が途中で切れたり、圧縮のタイミングがずれたりする。
// 各 expect の数値（262144 = 256K、131072 = 128K など）は tokenLimits.ts のテーブルに定めた値。

// 【補足】モデルカタログ（models.dev 由来、models/model-catalog.ts）をテスト用の固定エントリに差し替える。
// カタログはテーブルより優先して参照されるので、優先順位や部分的なエントリの扱いを検証するために使う。
// `importOriginal` で本物のモジュールを読み込み、versionSpellingAlias だけは本物を使っている。
vi.mock('../models/model-catalog.js', async (importOriginal) => {
  const entries: Record<string, { context?: number; output?: number }> = {
    'catalog-model': { context: 123_456, output: 7_890 },
    'qwen-catalog-context-only': { context: 50_000 },
    'qwen-catalog-tiny': { context: 5 },
    'qwen4-catalog-override': { context: 400_000 },
    // Spelling twins: `findTokenLimit` consults OUTPUT_PATTERNS against the
    // other spelling only when this one matched no row.
    // Spelling twins（綴り違いの双子）: `findTokenLimit` は、この綴りがどの行にも一致しなかった場合に限り、
    // もう一方の綴りに対して OUTPUT_PATTERNS を参照する。
    'glm-4-7': { context: 200_000, output: 131_072 },
    'qwen3-8-max': { context: 262_144, output: 131_072 },
  };
  // Only the catalog read is stubbed; versionSpellingAlias is a pure string
  // rewrite, so the twin fallback sees the real rule.
  // スタブにするのはカタログの読み取りだけ。versionSpellingAlias は純粋な文字列の書き換えなので、
  // 双子へのフォールバックは本物の規則で動く。
  const { versionSpellingAlias } =
    await importOriginal<typeof import('../models/model-catalog.js')>();
  return {
    lookupModelCatalog: (model: string) => entries[model],
    versionSpellingAlias,
  };
});

// 【補足】normalize(): 上限テーブルを引く前のモデル名正規化の規則を 1 つずつ確認する。
describe('normalize', () => {
  // 【補足】未知のルーティングタグ（':batch'）は右側が残る `family:model` 形式として扱われ、
  // 'batch' という名前になって既知の上限には一致しない（誤って Gemini の上限を適用しない）こと。
  it('keeps unrecognized batch routing tags out of token lookup', () => {
    expect(normalize('google/gemini-2.5-flash:batch')).toBe('batch');
    expect(
      knownTokenLimit('google/gemini-2.5-flash:batch', 'output'),
    ).toBeUndefined();
  });

  it('should lowercase and trim the model string', () => {
    expect(normalize('  GEMINI-1.5-PRO  ')).toBe('gemini-1.5-pro');
  });

  it('should strip provider prefixes', () => {
    expect(normalize('google/gemini-1.5-pro')).toBe('gemini-1.5-pro');
    expect(normalize('anthropic/claude-3.5-sonnet')).toBe('claude-3.5-sonnet');
  });

  it('should handle pipe and colon separators', () => {
    expect(normalize('qwen|qwen2.5:qwen2.5-1m')).toBe('qwen2.5-1m');
  });

  it('should keep the model name when the colon carries a variant tag', () => {
    // OpenRouter variants and Ollama / LM Studio tags put the colon on the
    // right of the model name — the opposite side from the `family:model`
    // form above — so the half worth keeping is the left one.
    // OpenRouter のバリアントや Ollama / LM Studio のタグは、モデル名の右側にコロンを置く（上の `family:model`
    // 形式とは逆側）ので、残すべきなのは左側である。
    expect(normalize('qwen/qwen3-coder:free')).toBe('qwen3-coder');
    expect(normalize('google/gemini-2.5-pro:online')).toBe('gemini-2.5-pro');
    expect(normalize('qwen/qwen3-coder:exacto')).toBe('qwen3-coder');
    expect(normalize('qwen2.5-coder:32b')).toBe('qwen2.5-coder');
    expect(normalize('llama3.1:8b-instruct-q4_k_m')).toBe('llama3.1');
    expect(normalize('qwen2.5-coder:latest')).toBe('qwen2.5-coder');
  });

  it('should collapse whitespace to a single hyphen', () => {
    expect(normalize('claude 3.5 sonnet')).toBe('claude-3.5-sonnet');
  });

  it('rewrites dotted-minor Claude aliases to the canonical hyphenated form', () => {
    expect(normalize('claude-opus-4.8')).toBe('claude-opus-4-8');
    // Multi-component and already-hyphenated-minor shapes fold too, so the
    // version parser and the limit tables agree on every alias shape.
    // 要素が多い形や、すでにハイフン区切りのマイナー版の形も同様に変換されるので、
    // バージョン解析と上限テーブルがあらゆる別名の形で一致する。
    expect(normalize('claude-opus-4.8.0')).toBe('claude-opus-4-8');
    expect(normalize('claude-opus-4-8.0')).toBe('claude-opus-4-8-0');
    // Space-separated display names reach the rewrite (ws collapse runs first).
    // 空白区切りの表示名も書き換えの対象になる（空白の集約が先に行われるため）。
    expect(normalize('Claude Opus 4.8')).toBe('claude-opus-4-8');
    // Family-agnostic: a not-yet-enumerated family still folds instead of
    // collapsing to the bare family name.
    // ファミリーに依存しない: まだ列挙されていないファミリーでも、ファミリー名だけに潰れずに変換される。
    expect(normalize('claude-newfam-5.1')).toBe('claude-newfam-5-1');
  });

  it('should remove date and version suffixes', () => {
    expect(normalize('gemini-1.5-pro-20250219')).toBe('gemini-1.5-pro');
    expect(normalize('gpt-4o-mini-v1')).toBe('gpt-4o-mini');
    expect(normalize('claude-3.7-sonnet-20240715')).toBe('claude-3.7-sonnet');
    expect(normalize('gpt-4.1-latest')).toBe('gpt-4.1');
    expect(normalize('gemini-2.0-flash-preview-20250520')).toBe(
      'gemini-2.0-flash',
    );
  });

  it('should remove quantization and numeric suffixes', () => {
    expect(normalize('qwen3-coder-7b-4bit')).toBe('qwen3-coder-7b');
    expect(normalize('llama-4-scout-int8')).toBe('llama-4-scout');
    expect(normalize('mistral-large-2-bf16')).toBe('mistral-large-2');
    expect(normalize('deepseek-v3.1-q4')).toBe('deepseek-v3.1');
    expect(normalize('qwen2.5-quantized')).toBe('qwen2.5');
  });

  it('should handle a combination of normalization rules', () => {
    expect(normalize('  Google/GEMINI-2.5-PRO:gemini-2.5-pro-20250605  ')).toBe(
      'gemini-2.5-pro',
    );
  });

  it('should handle empty or null input', () => {
    expect(normalize('')).toBe('');
    expect(normalize(undefined as unknown as string)).toBe('');
    expect(normalize(null as unknown as string)).toBe('');
  });

  it('should remove preview suffixes', () => {
    expect(normalize('gemini-2.0-flash-preview')).toBe('gemini-2.0-flash');
  });

  // 【補足】Qwen の '-latest' 付きの名前は、それ自体が別モデルとしてテーブルに載っているので残すこと。
  it('should not remove "-latest" from specific Qwen model names', () => {
    expect(normalize('qwen-plus-latest')).toBe('qwen-plus-latest');
    expect(normalize('qwen-flash-latest')).toBe('qwen-flash-latest');
    expect(normalize('qwen-vl-max-latest')).toBe('qwen-vl-max-latest');
  });

  it('should preserve date suffixes for Kimi K2 models', () => {
    expect(normalize('kimi-k2-0905-preview')).toBe('kimi-k2-0905');
    expect(normalize('kimi-k2-0711-preview')).toBe('kimi-k2-0711');
    expect(normalize('kimi-k2-turbo-preview')).toBe('kimi-k2-turbo');
  });

  it('should remove date like suffixes', () => {
    expect(normalize('deepseek-r1-0528')).toBe('deepseek-r1');
  });

  it('should remove literal "-latest" "-exp" suffixes', () => {
    expect(normalize('gpt-4.1-latest')).toBe('gpt-4.1');
    expect(normalize('deepseek-v3.2-exp')).toBe('deepseek-v3.2');
  });

  it('should remove suffix version numbers with "v" prefix', () => {
    expect(normalize('model-test-v1.1')).toBe('model-test');
    expect(normalize('model-v1.1')).toBe('model');
  });

  // 【補足】一般的には '-v1.1' のような版数接尾辞を除くが、DeepSeek の 'v4' は世代を表しテーブルのキーなので残すこと。
  it('should keep the DeepSeek V4 generation suffix the limit table keys on', () => {
    expect(normalize('deepseek-v4')).toBe('deepseek-v4');
    expect(normalize('deepseek-v4.1')).toBe('deepseek-v4.1');
  });

  it('should remove suffix version numbers w/o "v" prefix only if they are preceded by another dash', () => {
    expect(normalize('model-test-1.1')).toBe('model-test');
    expect(normalize('gpt-4.1')).toBe('gpt-4.1');
  });
});

// 【補足】tokenLimit(): 入力コンテキストウィンドウの大きさをプロバイダー・モデル系列ごとに確認する。
// 未知のモデルは既定値（DEFAULT_TOKEN_LIMIT = 200K）になる。
describe('tokenLimit', () => {
  it('uses 200K as the global default context window', () => {
    expect(DEFAULT_TOKEN_LIMIT).toBe(200_000);
  });

  describe('Google Gemini', () => {
    it('should return 1M for Gemini 4.x and its aliases', () => {
      expect(tokenLimit('gemini-4-neon')).toBe(1000000);
      expect(tokenLimit('gemini-4-pro-preview-20261121')).toBe(1000000);
      expect(tokenLimit('vertex_ai/gemini-4-flash')).toBe(1000000);
    });

    it('should return 1M for Gemini 3.x (latest)', () => {
      expect(tokenLimit('gemini-3-pro-preview')).toBe(1000000);
      expect(tokenLimit('gemini-3-flash-preview')).toBe(1000000);
      expect(tokenLimit('gemini-3.1-pro-preview')).toBe(1000000);
    });

    it('should return 1M for legacy Gemini (fallback)', () => {
      expect(tokenLimit('gemini-2.5-pro')).toBe(1000000);
      expect(tokenLimit('gemini-2.5-flash')).toBe(1000000);
      expect(tokenLimit('gemini-2.0-flash')).toBe(1000000);
      expect(tokenLimit('gemini-1.5-pro')).toBe(1000000);
      expect(tokenLimit('gemini-1.5-flash')).toBe(1000000);
    });
  });

  describe('OpenAI', () => {
    it('should return 272K for GPT-5.x (latest)', () => {
      expect(tokenLimit('gpt-5')).toBe(272000);
      expect(tokenLimit('gpt-5-mini')).toBe(272000);
      expect(tokenLimit('gpt-5.2')).toBe(272000);
      expect(tokenLimit('gpt-5.2-pro')).toBe(272000);
    });

    it('should return 128K for legacy GPT (fallback)', () => {
      expect(tokenLimit('gpt-4o')).toBe(131072);
      expect(tokenLimit('gpt-4o-mini')).toBe(131072);
      expect(tokenLimit('gpt-4.1')).toBe(131072);
      expect(tokenLimit('gpt-4')).toBe(131072);
    });

    it('should return 200K for o-series', () => {
      expect(tokenLimit('o3')).toBe(200000);
      expect(tokenLimit('o3-mini')).toBe(200000);
      expect(tokenLimit('o4-mini')).toBe(200000);
    });
  });

  describe('Anthropic Claude', () => {
    it('should return 1M for Opus 4.6 through 4.8', () => {
      expect(tokenLimit('claude-opus-4-6')).toBe(1_000_000);
      expect(tokenLimit('claude-opus-4-7')).toBe(1_000_000);
      expect(tokenLimit('vertex/claude-opus-4-8')).toBe(1_000_000);
    });

    it('should return 1M for dotted-minor Opus 4.6-4.8 aliases (LiteLLM/Vertex/Bedrock convention)', () => {
      // Model Group aliases exposed by LiteLLM/Vertex/Bedrock-style proxies
      // frequently use `.` between major and minor. normalize() rewrites
      // these to the canonical hyphenated form so a single downstream
      // pattern matches both conventions.
      // LiteLLM / Vertex / Bedrock 系のプロキシが公開するモデルグループの別名は、メジャー版とマイナー版の間に
      // `.` を使うことが多い。normalize() はこれを正規のハイフン区切りの形に書き換えるので、
      // 後段の 1 つのパターンで両方の表記に一致する。
      expect(tokenLimit('claude-opus-4.6')).toBe(1_000_000);
      expect(tokenLimit('claude-opus-4.7')).toBe(1_000_000);
      expect(tokenLimit('claude-opus-4.8')).toBe(1_000_000);
      expect(tokenLimit('vertex/claude-opus-4.8')).toBe(1_000_000);
      expect(tokenLimit('bedrock/claude-opus-4.8')).toBe(1_000_000);
    });

    it('should return 1M for dotted-revision and space-separated Opus aliases', () => {
      // Semver-style groups and hyphenated-minor-with-dotted-revision must not
      // collapse to the generic 200K fallback while the version parser accepts
      // them (the two subsystems would otherwise disagree).
      // セマンティックバージョニング風の表記や、ハイフン区切りのマイナー版にドット区切りのリビジョンが付いた表記は、
      // バージョン解析が受け付ける以上、汎用の 200K のフォールバックに落ちてはならない
      // （そうでないと 2 つの仕組みの判断が食い違う）。
      expect(tokenLimit('claude-opus-4.8.0')).toBe(1_000_000);
      expect(tokenLimit('claude-opus-4-8.0')).toBe(1_000_000);
      expect(tokenLimit('claude-opus-4-8.1')).toBe(1_000_000);
      // Display-style names pasted into a model field.
      // 表示用の名前がモデル欄にそのまま貼り付けられた場合。
      expect(tokenLimit('Claude Opus 4.8')).toBe(1_000_000);
      expect(tokenLimit('claude opus 4.8')).toBe(1_000_000);
    });

    it('should return 1M for Opus 5.x (bare major and dotted/hyphenated minors)', () => {
      expect(tokenLimit('claude-opus-5')).toBe(1_000_000);
      expect(tokenLimit('claude-opus-5-0')).toBe(1_000_000);
      expect(tokenLimit('claude-opus-5-1')).toBe(1_000_000);
      expect(tokenLimit('claude-opus-5.0')).toBe(1_000_000);
      expect(tokenLimit('claude-opus-5.1')).toBe(1_000_000);
      expect(tokenLimit('vertex/claude-opus-5')).toBe(1_000_000);
      expect(tokenLimit('bedrock/claude-opus-5-0')).toBe(1_000_000);
    });

    it('should return 200K for other Claude models', () => {
      expect(tokenLimit('claude-sonnet-4-6')).toBe(200000);
      expect(tokenLimit('claude-sonnet-4')).toBe(200000);
      expect(tokenLimit('claude-opus-4')).toBe(200000);
      expect(tokenLimit('claude-3.5-sonnet')).toBe(200000);
      expect(tokenLimit('claude-3.7-sonnet')).toBe(200000);
    });
  });

  describe('Alibaba Qwen', () => {
    it('should return 1M for commercial Qwen3 models', () => {
      expect(tokenLimit('qwen3-coder-plus')).toBe(1000000);
      expect(tokenLimit('qwen3-coder-plus-20250601')).toBe(1000000);
      expect(tokenLimit('qwen3-coder-flash')).toBe(1000000);
      expect(tokenLimit('qwen3.5-plus')).toBe(1000000);
      expect(tokenLimit('coder-model')).toBe(1000000);
    });

    it('should return 256K for Qwen3 non-commercial models', () => {
      expect(tokenLimit('qwen3-max')).toBe(262144);
      expect(tokenLimit('qwen3-max-2026-01-23')).toBe(262144);
      expect(tokenLimit('qwen3-vl-plus')).toBe(262144);
      expect(tokenLimit('qwen3-coder-7b')).toBe(262144);
      expect(tokenLimit('qwen3-coder-next')).toBe(262144);
    });

    it('should return 1M for the qwen4 generation', () => {
      expect(tokenLimit('qwen4')).toBe(1000000);
      expect(tokenLimit('qwen4-max')).toBe(1000000);
      expect(tokenLimit('qwen4-plus')).toBe(1000000);
      expect(tokenLimit('qwen4-coder-plus')).toBe(1000000);
      // A later minor must not need another code change.
      // 後のマイナー版が出ても、コードの変更が不要であること。
      expect(tokenLimit('qwen4.5-max')).toBe(1000000);
      expect(tokenLimit('qwen4-max-2026-10-01')).toBe(1000000);
      expect(tokenLimit('openai/qwen4-max')).toBe(1000000);
    });

    // 【補足】カタログにエントリがあれば、qwen4 系列のテーブル行（1M）よりカタログ値（400K）を優先すること。
    it('should let a qwen4 catalog entry outrank the family row', () => {
      expect(tokenLimit('qwen4-catalog-override')).toBe(400000);
    });

    it('should return 1M for studio latest models', () => {
      expect(tokenLimit('qwen-plus-latest')).toBe(1000000);
      expect(tokenLimit('qwen-flash-latest')).toBe(1000000);
    });

    it('should return 1M for the invite-only latest series aliases', () => {
      expect(tokenLimit('qwen-latest-series-invite-202610-m4')).toBe(1000000);
      // A later invite code must not need another code change.
      // 後の招待コードが出ても、コードの変更が不要であること。
      expect(tokenLimit('qwen-latest-series-invite-202611-m5')).toBe(1000000);
      // The beta-series spelling, whose trailing -v28 normalize() strips as a
      // version rather than a date.
      // beta シリーズの綴り。末尾の -v28 は normalize() が日付ではなく版数として取り除く。
      expect(tokenLimit('qwen-latest-series-invite-beta-v28')).toBe(1000000);
      // Without the trailing code, normalize() strips the date instead.
      // 末尾のコードが無い場合は、代わりに normalize() が日付を取り除く。
      expect(tokenLimit('qwen-latest-series-invite-202610')).toBe(1000000);
      expect(tokenLimit('openai/qwen-latest-series-invite-202610-m4')).toBe(
        1000000,
      );
    });

    // 【補足】接頭辞の文字が同じだけの別名（'qwen-latest-seriesfoo'）を招待制シリーズとして扱わず、Qwen の既定値にすること。
    it('should not claim ids that only share the series prefix letters', () => {
      expect(tokenLimit('qwen-latest-seriesfoo')).toBe(262144);
    });

    it('should return 256K for Qwen fallback', () => {
      expect(tokenLimit('qwen-plus')).toBe(262144);
      expect(tokenLimit('qwen-turbo')).toBe(262144);
      expect(tokenLimit('qwen2.5')).toBe(262144);
      expect(tokenLimit('qwen-vl-max-latest')).toBe(262144);
    });
  });

  describe('DeepSeek', () => {
    it('should return 1M for DeepSeek V4 models', () => {
      expect(tokenLimit('deepseek-v4')).toBe(1000000);
      expect(tokenLimit('deepseek-v4-flash')).toBe(1000000);
      expect(tokenLimit('deepseek-v4-pro')).toBe(1000000);
    });

    it('should return 1M/384K for the official API deepseek-flash name', () => {
      // api.deepseek.com serves V4 flash as `deepseek-flash`; the DashScope
      // spelling `deepseek-v4.1-flash` is rejected by the official endpoint.
      // api.deepseek.com は V4 flash を `deepseek-flash` という名前で提供する。DashScope での綴り
      // `deepseek-v4.1-flash` は公式エンドポイントでは拒否される。
      expect(tokenLimit('deepseek-flash')).toBe(1000000);
      expect(tokenLimit('deepseek-flash', 'output')).toBe(384000);
    });

    it('should return 128K for DeepSeek models', () => {
      expect(tokenLimit('deepseek-r1')).toBe(131072);
      expect(tokenLimit('deepseek-v3')).toBe(131072);
      expect(tokenLimit('deepseek-chat')).toBe(131072);
    });
  });

  describe('Zhipu GLM', () => {
    it('should default GLM-5.2+ and GLM-6.x onward to 1M (forward default)', () => {
      expect(tokenLimit('glm-5.2')).toBe(1000000);
      expect(tokenLimit('GLM-5.2')).toBe(1000000);
      expect(tokenLimit('glm-5.3')).toBe(1000000);
      expect(tokenLimit('glm-6')).toBe(1000000);
      expect(tokenLimit('glm-6.5')).toBe(1000000);
      expect(tokenLimit('glm-10')).toBe(1000000); // two-digit major （2 桁のメジャー版）
    });

    it('should strip third-party deploy prefixes before matching', () => {
      expect(tokenLimit('zai/GLM-5.2')).toBe(1000000);
      expect(tokenLimit('pai/glm-5.3')).toBe(1000000);
      expect(tokenLimit('pai/glm-5.1')).toBe(202752);
    });

    it('should pin GLM-5 / 5.1 and GLM-4.x to 200K', () => {
      expect(tokenLimit('glm-5')).toBe(202752);
      expect(tokenLimit('glm-5.0')).toBe(202752);
      expect(tokenLimit('glm-5.1')).toBe(202752);
      expect(tokenLimit('glm-4.7')).toBe(202752);
    });

    // 【補足】版数が数字でない GLM の名前は、新世代（1M）と推測せず保守的な既定値（約 200K）にすること。
    it('should keep non-numeric GLM names on the conservative fallback', () => {
      expect(tokenLimit('glm-z1')).toBe(202752);
    });

    it('should return 200K for legacy GLM (fallback)', () => {
      expect(tokenLimit('glm-4.5')).toBe(202752);
      expect(tokenLimit('glm-4.5v')).toBe(202752);
      expect(tokenLimit('glm-4.5-air')).toBe(202752);
    });
  });

  describe('MiniMax', () => {
    it('should return 1M for MiniMax-M3', () => {
      expect(tokenLimit('MiniMax-M3')).toBe(1000000);
    });

    it('should return 196608 for MiniMax-M2.5 (latest)', () => {
      expect(tokenLimit('MiniMax-M2.5')).toBe(196608);
    });

    it('should return 200K for MiniMax fallback', () => {
      expect(tokenLimit('MiniMax-M2.1')).toBe(200000);
    });
  });

  describe('Moonshot Kimi', () => {
    it('should return 256K for Kimi models', () => {
      expect(tokenLimit('kimi-k2.5')).toBe(262144);
      expect(tokenLimit('kimi-k2-0905')).toBe(262144);
      expect(tokenLimit('kimi-k2-turbo')).toBe(262144);
    });

    it('should return 1M for the K3 generation, prefixed or bare', () => {
      expect(tokenLimit('kimi-k3')).toBe(1000000);
      expect(tokenLimit('kimi-k3.1-pro')).toBe(1000000);
      expect(tokenLimit('kimi-k3.1-pro-highspeed')).toBe(1000000);
      expect(tokenLimit('k3.1-pro')).toBe(1000000);
      expect(tokenLimit('k3.1-pro-highspeed')).toBe(1000000);
      expect(tokenLimit('k3.1-pro-high-speed')).toBe(1000000);
      expect(tokenLimit('moonshot/k3.1-pro')).toBe(1000000);
    });

    // 【補足】名前に '256k' を含む K3 の派生モデルは、K3 世代の 1M 規則より優先して 256K になること。
    it('should keep the K3 256K variant out of the 1M rule', () => {
      expect(tokenLimit('k3-256k')).toBe(262144);
      expect(tokenLimit('kimi-k3-256k')).toBe(262144);
      expect(tokenLimit('moonshot/k3-256k')).toBe(262144);
    });
  });

  describe('Other models', () => {
    it('should return correct limits for other known models', () => {
      expect(tokenLimit('seed-oss')).toBe(524288);
    });

    it('should return the default token limit for unknown models', () => {
      expect(tokenLimit('llama-4-scout')).toBe(DEFAULT_TOKEN_LIMIT);
    });
  });

  it('should return the default token limit for an unknown model', () => {
    expect(tokenLimit('unknown-model-v1.0')).toBe(DEFAULT_TOKEN_LIMIT);
    expect(tokenLimit('mistral-large-2')).toBe(DEFAULT_TOKEN_LIMIT);
  });

  it('should return the correct limit for a complex model string', () => {
    expect(tokenLimit('  a/b/c|GPT-4o:gpt-4o-2024-05-13-q4  ')).toBe(131072);
  });

  it('should handle case-insensitive model names', () => {
    expect(tokenLimit('GPT-4O')).toBe(131072);
    expect(tokenLimit('CLAUDE-3.5-SONNET')).toBe(200000);
  });
});

// 【補足】OpenRouter の ':free' や Ollama の ':32b' のようなバリアントタグ付きの ID でも、
// タグ無しと同じ上限が得られることを確認する。
describe('variant-tagged model ids', () => {
  it('resolves the same limit with and without the tag', () => {
    for (const [tagged, bare] of [
      ['qwen/qwen3-coder:free', 'qwen/qwen3-coder'],
      ['google/gemini-2.5-pro:online', 'google/gemini-2.5-pro'],
      ['openai/gpt-5:free', 'openai/gpt-5'],
      ['qwen2.5-coder:32b', 'qwen2.5-coder'],
      ['qwen3-coder-plus:nitro', 'qwen3-coder-plus'],
      ['qwen/qwen3-coder:exacto', 'qwen/qwen3-coder'],
      ['moonshotai/kimi-k2-0905:exacto', 'moonshotai/kimi-k2-0905'],
    ] as Array<[string, string]>) {
      expect(tokenLimit(tagged)).toBe(tokenLimit(bare));
      expect(tokenLimit(tagged, 'output')).toBe(tokenLimit(bare, 'output'));
    }
  });

  it('reports the real window rather than the default fallback', () => {
    // Pinned absolutely as well as relatively: if both sides of the
    // comparison above regressed to the default the pairs would still match.
    // 相対比較だけでなく絶対値でも固定する: 上の比較で両側とも既定値に退行した場合、
    // ペアは一致したままになってしまうため。
    expect(tokenLimit('qwen/qwen3-coder:free')).toBe(262_144);
    expect(tokenLimit('google/gemini-2.5-pro:online')).toBe(1_000_000);
    expect(tokenLimit('openai/gpt-5:free')).toBe(272_000);
    expect(tokenLimit('qwen2.5-coder:32b')).toBe(262_144);
    expect(tokenLimit('qwen/qwen3-coder:exacto')).toBe(262_144);
  });

  it('still keeps the right half of a prefixed id', () => {
    // The guard against over-correcting: a colon suffix is dropped only when
    // it looks like a tag, so the `family:model` forms stay as they were.
    // 修正しすぎの防止: コロン以降はタグらしく見える場合だけ取り除くので、`family:model` 形式は従来どおり右側が残る。
    expect(tokenLimit('qwen|qwen2.5:qwen2.5-1m')).toBe(262_144);
    expect(tokenLimit('  a/b/c|GPT-4o:gpt-4o-2024-05-13-q4  ')).toBe(131_072);
  });
});

// 【補足】knownTokenLimit(): tokenLimit() と違い、未知のモデルでは既定値で埋めず undefined を返す
// （呼び出し側が「上限が分かっているか」を区別できる）。
describe('knownTokenLimit', () => {
  it('returns a limit for known input models', () => {
    expect(knownTokenLimit('qwen3-max')).toBe(262144);
    expect(knownTokenLimit('gpt-5')).toBe(272000);
  });

  it('returns a limit for known output models', () => {
    expect(knownTokenLimit('qwen3-max', 'output')).toBe(32768);
  });

  it('returns undefined for unknown models instead of the default fallback', () => {
    expect(knownTokenLimit('unknown-model-v1.0')).toBeUndefined();
  });
});

// 【補足】tokenLimit(model, 'output'): 1 回の応答で生成できる最大出力トークン数の確認。
// hasExplicitOutputLimit() は厳選テーブルに明示的な出力上限がある（ユーザーの max_tokens 指定も制限する）かを返す。
describe('tokenLimit with output type', () => {
  describe('latest models output limits', () => {
    it('should return correct output limits for GPT-5.x', () => {
      expect(tokenLimit('gpt-5.2', 'output')).toBe(131072);
      expect(tokenLimit('gpt-5-mini', 'output')).toBe(131072);
    });

    it('should return 64K output for Gemini 4.x and its aliases', () => {
      expect(tokenLimit('gemini-4-neon', 'output')).toBe(65536);
      expect(tokenLimit('gemini-4-pro-preview-20261121', 'output')).toBe(65536);
      expect(tokenLimit('vertex_ai/gemini-4-flash', 'output')).toBe(65536);
      expect(hasExplicitOutputLimit('gemini-4-neon')).toBe(true);
    });

    it('should return correct output limits for Gemini 3.x', () => {
      expect(tokenLimit('gemini-3-pro-preview', 'output')).toBe(65536);
      expect(tokenLimit('gemini-3-flash-preview', 'output')).toBe(65536);
    });

    it('should return correct output limits for Claude Opus 4.6 through 4.8', () => {
      expect(tokenLimit('claude-opus-4-6', 'output')).toBe(128_000);
      expect(tokenLimit('claude-opus-4-7', 'output')).toBe(128_000);
      expect(tokenLimit('vertex/claude-opus-4-8', 'output')).toBe(128_000);
      expect(tokenLimit('claude-sonnet-4-6', 'output')).toBe(65536);
    });

    it('should return 128K output for dotted-minor Opus 4.6-4.8 aliases', () => {
      expect(tokenLimit('claude-opus-4.6', 'output')).toBe(128_000);
      expect(tokenLimit('claude-opus-4.7', 'output')).toBe(128_000);
      expect(tokenLimit('claude-opus-4.8', 'output')).toBe(128_000);
      expect(tokenLimit('vertex/claude-opus-4.8', 'output')).toBe(128_000);
      expect(tokenLimit('bedrock/claude-opus-4.8', 'output')).toBe(128_000);
    });

    it('should return 128K output for dotted-revision and space-separated Opus aliases', () => {
      expect(tokenLimit('claude-opus-4.8.0', 'output')).toBe(128_000);
      expect(tokenLimit('claude-opus-4-8.0', 'output')).toBe(128_000);
      expect(tokenLimit('Claude Opus 4.8', 'output')).toBe(128_000);
      expect(tokenLimit('claude opus 4.8', 'output')).toBe(128_000);
    });

    it('should return 128K output for Opus 5.x (bare major and dotted/hyphenated minors)', () => {
      expect(tokenLimit('claude-opus-5', 'output')).toBe(128_000);
      expect(tokenLimit('claude-opus-5-0', 'output')).toBe(128_000);
      expect(tokenLimit('claude-opus-5-1', 'output')).toBe(128_000);
      expect(tokenLimit('claude-opus-5.0', 'output')).toBe(128_000);
      expect(tokenLimit('claude-opus-5.1', 'output')).toBe(128_000);
      expect(tokenLimit('vertex/claude-opus-5', 'output')).toBe(128_000);
      expect(tokenLimit('bedrock/claude-opus-5-0', 'output')).toBe(128_000);
    });
  });

  describe('legacy model output fallbacks', () => {
    it('should return fallback output limits for legacy GPT', () => {
      expect(tokenLimit('gpt-4o', 'output')).toBe(16384);
    });

    it('should return fallback output limits for legacy Gemini', () => {
      expect(tokenLimit('gemini-2.5-pro', 'output')).toBe(8192);
    });

    it('should return fallback output limits for legacy Claude', () => {
      expect(tokenLimit('claude-sonnet-4', 'output')).toBe(65536);
      expect(tokenLimit('claude-opus-4', 'output')).toBe(65536);
    });
  });

  describe('Qwen output limits', () => {
    it('should return correct output limits for Qwen models', () => {
      expect(tokenLimit('qwen3.5-plus', 'output')).toBe(65536);
      expect(tokenLimit('qwen3.6-plus', 'output')).toBe(65536);
      expect(tokenLimit('coder-model', 'output')).toBe(65536);
      // Models without specific output limits fall back to Qwen default (32K)
      // 個別の出力上限が無いモデルは Qwen の既定値（32K）にフォールバックする。
      expect(tokenLimit('qwen3-max', 'output')).toBe(32768);
      expect(tokenLimit('qwen3-max-2026-01-23', 'output')).toBe(32768);
    });

    it('should size qwen4-max output for thinking + answer (262,144)', () => {
      expect(tokenLimit('qwen4-max', 'output')).toBe(262144);
      expect(tokenLimit('qwen4-max-2026-10-01', 'output')).toBe(262144);
      expect(hasExplicitOutputLimit('qwen4-max')).toBe(true);
    });

    it('keeps other qwen4 routes on the shipped output fallback', () => {
      // The combined thinking+answer cap is a qwen4-max contract, not a
      // whole-generation one; other qwen4* ids keep the 32K Qwen fallback.
      // 思考（thinking）と回答を合わせた上限は qwen4-max だけの取り決めで、世代全体のものではない。
      // 他の qwen4* の ID は 32K の Qwen フォールバックのまま。
      expect(tokenLimit('qwen4-plus', 'output')).toBe(32768);
      expect(tokenLimit('qwen4.5-max', 'output')).toBe(32768);
    });

    it('should exempt qwen4-max from the flat auto output ceiling', () => {
      // max_tokens caps CoT + answer together, so the 64K auto ceiling would
      // be consumed by thinking alone.
      // max_tokens は思考過程（CoT）と回答の合計を制限するので、64K の自動上限では思考だけで使い切ってしまう。
      expect(defaultOutputCeiling('qwen4-max')).toBe(262144);
      // qwen3.8-max keeps the flat auto ceiling (its max_tokens excludes CoT).
      // qwen3.8-max は一律の自動上限のまま（その max_tokens は CoT を含まない）。
      expect(defaultOutputCeiling('qwen3.8-max')).toBe(64000);
      expect(defaultOutputCeiling('qwen4-plus')).toBe(32768);
    });
  });

  describe('other output limits', () => {
    it('should return correct output limits for DeepSeek', () => {
      expect(tokenLimit('deepseek-v4', 'output')).toBe(384000);
      expect(tokenLimit('deepseek-v4-flash', 'output')).toBe(384000);
      expect(tokenLimit('deepseek-v4-pro', 'output')).toBe(384000);
      expect(tokenLimit('deepseek-reasoner', 'output')).toBe(65536);
      expect(tokenLimit('deepseek-r1', 'output')).toBe(65536);
      expect(tokenLimit('deepseek-r1-0528', 'output')).toBe(65536);
      expect(tokenLimit('deepseek-chat', 'output')).toBe(8192);
    });

    it('should return correct output limits for GLM', () => {
      expect(tokenLimit('glm-5.2', 'output')).toBe(131072);
      expect(tokenLimit('GLM-5.2', 'output')).toBe(131072);
      expect(tokenLimit('glm-5.1', 'output')).toBe(131072);
      expect(tokenLimit('glm-5', 'output')).toBe(131072);
      expect(tokenLimit('glm-5-turbo', 'output')).toBe(131072);
      expect(tokenLimit('glm-4.7', 'output')).toBe(16384);
    });

    it('should return correct output limits for MiniMax', () => {
      expect(tokenLimit('MiniMax-M2.5', 'output')).toBe(65536);
    });

    it('should return correct output limits for Kimi', () => {
      expect(tokenLimit('kimi-k2.5', 'output')).toBe(32768);
    });
  });

  describe('default output limits', () => {
    it('should return the default output limit for unknown models', () => {
      expect(tokenLimit('unknown-model', 'output')).toBe(
        DEFAULT_OUTPUT_TOKEN_LIMIT,
      );
    });
  });

  describe('input vs output comparison', () => {
    it('should return different limits for input vs output', () => {
      expect(tokenLimit('qwen3-max', 'input')).toBe(262144);
      expect(tokenLimit('qwen3-max', 'output')).toBe(32768);
    });

    it('should default to input type when no type is specified', () => {
      expect(tokenLimit('qwen3-coder-plus')).toBe(1000000);
      expect(tokenLimit('unknown-model')).toBe(DEFAULT_TOKEN_LIMIT);
    });
  });

  describe('normalization with output limits', () => {
    it('should handle normalized model names for output limits', () => {
      expect(tokenLimit('QWEN3-MAX', 'output')).toBe(32768);
      expect(tokenLimit('qwen3-max-20250601', 'output')).toBe(32768);
    });
  });
});

// 【補足】clampOutputTokensToWindow(ceiling, window, prompt): 送信する max_tokens を
//   min(ceiling, window − prompt − margin) に収める。margin = max(10K, window の 5%)（outputClampMargin）。
// ただし残りが少ないときは下限 MIN_CLAMPED_OUTPUT_TOKENS（4K）を使い、その下限も window − prompt を超えないよう抑える。
// 目的は「プロンプト + max_tokens ≦ コンテキストウィンドウ」の不変条件を守り、プロバイダーの長さ超過エラーを防ぐこと。
describe('clampOutputTokensToWindow', () => {
  it('returns the ceiling when the window has plenty of room', () => {
    // 200K window, 50K prompt, margin = max(10K, 5%×200K) = 10K:
    // room = 140K, ceiling 32K binds.
    // ウィンドウ 200K、プロンプト 50K、余白 = max(10K, 5%×200K) = 10K:
    // 残り = 140K なので、上限 32K が効く。
    expect(clampOutputTokensToWindow(32_000, 200_000, 50_000)).toBe(32_000);
  });

  it('tapers to the room left as the prompt approaches the window', () => {
    // 200K window, 170K prompt: room = 200K − 170K − 10K = 20K < 32K ceiling.
    // ウィンドウ 200K、プロンプト 170K: 残り = 200K − 170K − 10K = 20K < 上限 32K。
    expect(clampOutputTokensToWindow(32_000, 200_000, 170_000)).toBe(20_000);
  });

  it('keeps prompt + max_tokens under the window (issue #5950 invariant)', () => {
    // The #5950 shape: 131K window, ~71K prompt, 64K ceiling. The clamp must
    // never let prompt + output exceed the window.
    // #5950 の状況: ウィンドウ 131K、プロンプト約 71K、上限 64K。この制限処理は、
    // プロンプト + 出力がウィンドウを超えることを決して許してはならない。
    const window = 131_072;
    const prompt = 71_349;
    const clamped = clampOutputTokensToWindow(64_000, window, prompt);
    expect(prompt + clamped).toBeLessThanOrEqual(window);
    expect(clamped).toBe(window - prompt - outputClampMargin(window));
  });

  it('floors at MIN_CLAMPED_OUTPUT_TOKENS when the window can hold it', () => {
    // 40K window, 30K prompt: room = 40K − 30K − 10K = 0, so the floor binds —
    // and 30K + 4K still fits, which is the only case where it may.
    // ウィンドウ 40K、プロンプト 30K: 残り = 40K − 30K − 10K = 0 なので下限が効く。
    // そして 30K + 4K はまだ収まる — 下限を使ってよいのはこの場合だけである。
    expect(clampOutputTokensToWindow(32_000, 40_000, 30_000)).toBe(
      MIN_CLAMPED_OUTPUT_TOKENS,
    );
  });

  it('caps the floor by the room the window has left (issue #13252)', () => {
    // 8192 window, 5000 prompt: the 10K margin floor pushes room to −6808, so
    // an uncapped 4K floor returned 4000 and 5000 + 4000 = 9000 > 8192 — the
    // exact invariant this function promises. Capping the floor by
    // `window − prompt` keeps the request inside the window. 3192 is also what
    // the side-query path already asserts for this same input (#13244, 'keeps
    // prompt + max_tokens inside a window smaller than the output floor').
    // ウィンドウ 8192、プロンプト 5000: 10K の余白により残りは −6808 になるので、上限で抑えない 4K の下限だと
    // 4000 を返し、5000 + 4000 = 9000 > 8192 となって、この関数が約束する不変条件そのものを破っていた。
    // 下限を `window − prompt` で抑えれば、リクエストはウィンドウ内に収まる。3192 は、同じ入力に対して
    // サイドクエリの経路がすでに検証している値でもある（#13244、'keeps prompt + max_tokens inside a window
    // smaller than the output floor'）。
    expect(clampOutputTokensToWindow(32_000, 8_192, 5_000)).toBe(3_192);
    expect(
      5_000 + clampOutputTokensToWindow(32_000, 8_192, 5_000),
    ).toBeLessThanOrEqual(8_192);
  });

  it('keeps prompt + max_tokens within the window across small windows', () => {
    // Below ≈26.7K the 10K margin floor plus the 4K output floor exceed the
    // window, so this is the whole reachable region — including the un-gated
    // (4192, 6963] band on an 8192 window that #13252 reports.
    // 約 26.7K 未満では 10K の余白と 4K の出力下限の合計がウィンドウを超えるので、ここが到達し得る領域全体になる
    // （#13252 が報告した、8192 のウィンドウでの制限のかからない (4192, 6963] の帯域を含む）。
    // 【補足】プロンプト長を 997 刻みで総当たりし、すべてで不変条件と「1 以上」を確認している。
    for (const window of [8_192, 16_384, 26_000, 32_768]) {
      for (let prompt = 1; prompt < window; prompt += 997) {
        const maxTokens = clampOutputTokensToWindow(64_000, window, prompt);
        expect(prompt + maxTokens).toBeLessThanOrEqual(window);
        expect(maxTokens).toBeGreaterThanOrEqual(1);
      }
    }
  });

  it('is unchanged wherever room already reaches the floor', () => {
    // Regression guard: capping the floor must not move a single window that
    // had room for it. Each expectation is the pre-cap formula.
    // 退行防止: 下限を抑える変更によって、下限分の余裕があったウィンドウの結果が 1 つでも変わってはならない。
    // 各期待値は、変更前の計算式によるもの。
    // 【補足】`Array<[ceiling: number, ...]>` はラベル付きタプル型（要素に名前を付けたタプル）。
    const cases: Array<[ceiling: number, window: number, prompt: number]> = [
      [32_000, 200_000, 50_000],
      [32_000, 200_000, 170_000],
      [64_000, 131_072, 71_349],
      [64_000, 1_000_000, 500_000],
      [8_000, 40_000, 10_000],
    ];
    for (const [ceiling, window, prompt] of cases) {
      const room = window - prompt - outputClampMargin(window);
      expect(room).toBeGreaterThanOrEqual(MIN_CLAMPED_OUTPUT_TOKENS);
      expect(clampOutputTokensToWindow(ceiling, window, prompt)).toBe(
        Math.min(ceiling, room),
      );
    }
  });

  it('never sends max_tokens below 1 when the prompt fills the window', () => {
    // Prompt at/above the window: no valid max_tokens exists, so return the
    // smallest provider-valid value instead of ≤ 0 — compaction / hard-rescue
    // owns this regime. Same shape as computeCompactionOutputBudget.
    // プロンプトがウィンドウ以上: 有効な max_tokens は存在しないので、0 以下ではなくプロバイダーが受け付ける
    // 最小値を返す — この状況は圧縮（compaction）や強制救済の担当である。computeCompactionOutputBudget と同じ形。
    expect(clampOutputTokensToWindow(32_000, 40_000, 39_000)).toBe(1_000);
    expect(clampOutputTokensToWindow(32_000, 40_000, 60_000)).toBe(1);
  });

  // 【補足】余白（margin）は大きなウィンドウではウィンドウの 5% に比例し、小さなウィンドウでは 10K の下限になること。
  it('scales the margin at 5% for huge windows', () => {
    expect(outputClampMargin(200_000)).toBe(10_000);
    expect(outputClampMargin(1_000_000)).toBe(50_000);
    // Small windows keep the 10K floor.
    // 小さなウィンドウでは 10K の下限のまま。
    expect(outputClampMargin(40_000)).toBe(10_000);
    // 1M window, 500K prompt: room = 1M − 500K − 50K = 450K, ceiling binds.
    // ウィンドウ 1M、プロンプト 500K: 残り = 1M − 500K − 50K = 450K なので、上限が効く。
    expect(clampOutputTokensToWindow(64_000, 1_000_000, 500_000)).toBe(64_000);
  });

  it('respects an explicit ceiling below the room', () => {
    expect(clampOutputTokensToWindow(8_000, 40_000, 10_000)).toBe(8_000);
  });

  it('never inflates an explicit ceiling below the floor (review finding)', () => {
    // QWEN_CODE_MAX_OUTPUT_TOKENS=2000 on a capacity-constrained backend:
    // the floor applies to the ROOM, not to the user's explicit ceiling.
    // 容量の限られたバックエンドで QWEN_CODE_MAX_OUTPUT_TOKENS=2000 と設定した場合:
    // 下限が適用されるのは「残り」に対してであり、ユーザーが明示した上限に対してではない。
    expect(clampOutputTokensToWindow(2_000, 200_000, 50_000)).toBe(2_000);
    // Even with no room left, a ceiling below the (capped) floor is preserved:
    // 40_000 − 39_000 leaves 1_000, and 500 < 1_000 still wins.
    // 残りが無くても、（抑えた後の）下限より小さい上限はそのまま守られる:
    // 40_000 − 39_000 で 1_000 が残り、500 < 1_000 なので 500 が採用される。
    expect(clampOutputTokensToWindow(500, 40_000, 39_000)).toBe(500);
    // The ceiling remains an upper bound on a tight window, and a larger one
    // does not lift the result past the capped floor.
    // 窮屈なウィンドウでも上限は上限のまま働き、大きな上限を指定しても結果が抑えた後の下限を超えて引き上げられることはない。
    expect(clampOutputTokensToWindow(32_000, 40_000, 39_000)).toBe(1_000);
  });

  // 【補足】自動の出力上限（OUTPUT_TOKEN_CEILING）と、出力切れ時に引き上げる目標値（ESCALATED_MAX_TOKENS）が一致していること。
  it('keeps OUTPUT_TOKEN_CEILING aligned with the escalation target', () => {
    expect(OUTPUT_TOKEN_CEILING).toBe(ESCALATED_MAX_TOKENS);
  });
});

// 【補足】defaultOutputCeiling(): ユーザー指定が無いときに使う max_tokens の既定上限。
// モデルの出力上限を OUTPUT_TOKEN_CEILING（64K）で頭打ちにするが、Claude Opus 4.6 以降などは例外として 128K を許す。
describe('defaultOutputCeiling', () => {
  it('clips a model advertising more than the ceiling down to it', () => {
    // deepseek-v4 advertises 384K output → clipped to OUTPUT_TOKEN_CEILING.
    // deepseek-v4 は 384K の出力を公称している → OUTPUT_TOKEN_CEILING に切り詰められる。
    expect(defaultOutputCeiling('deepseek-v4-pro')).toBe(OUTPUT_TOKEN_CEILING);
  });

  it('leaves a model below the ceiling untouched', () => {
    // kimi-k2.5 advertises 32,768 output, below the 64K ceiling.
    // kimi-k2.5 は 32,768 の出力を公称しており、64K の上限より小さい。
    expect(defaultOutputCeiling('kimi-k2.5')).toBe(32_768);
  });

  it('allows Claude Opus 4.6 through 4.8 to use the full 128K default', () => {
    expect(defaultOutputCeiling('claude-opus-4-6')).toBe(128_000);
    expect(defaultOutputCeiling('claude-opus-4-7')).toBe(128_000);
    expect(defaultOutputCeiling('vertex/claude-opus-4-8')).toBe(128_000);
  });

  it('extends the 128K ceiling exemption to dotted-minor Opus 4.6-4.8 aliases', () => {
    expect(defaultOutputCeiling('claude-opus-4.6')).toBe(128_000);
    expect(defaultOutputCeiling('claude-opus-4.7')).toBe(128_000);
    expect(defaultOutputCeiling('claude-opus-4.8')).toBe(128_000);
    expect(defaultOutputCeiling('vertex/claude-opus-4.8')).toBe(128_000);
  });

  it('extends the 128K ceiling exemption to dotted-revision and space-separated Opus aliases', () => {
    expect(defaultOutputCeiling('claude-opus-4.8.0')).toBe(128_000);
    expect(defaultOutputCeiling('claude-opus-4-8.0')).toBe(128_000);
    expect(defaultOutputCeiling('Claude Opus 4.8')).toBe(128_000);
  });

  it('extends the 128K ceiling exemption to Opus 5.x', () => {
    expect(defaultOutputCeiling('claude-opus-5')).toBe(128_000);
    expect(defaultOutputCeiling('claude-opus-5-0')).toBe(128_000);
    expect(defaultOutputCeiling('claude-opus-5-1')).toBe(128_000);
    expect(defaultOutputCeiling('claude-opus-5.0')).toBe(128_000);
    expect(defaultOutputCeiling('vertex/claude-opus-5')).toBe(128_000);
  });

  it('uses the default output limit for an unknown model', () => {
    expect(defaultOutputCeiling('some-unknown-model')).toBe(
      Math.min(DEFAULT_OUTPUT_TOKEN_LIMIT, OUTPUT_TOKEN_CEILING),
    );
  });
});

// 【補足】reconcileMaxTokens(config, request): 設定の max_tokens とリクエスト側の値の両方が数値なら小さい方を返す。
// どちらかが無ければ undefined（呼び出し側の anthropicContentGenerator.ts 等が独自のフォールバックを使う）。
describe('reconcileMaxTokens', () => {
  it('takes the smaller when both are numbers (user ceiling never overrides clamp upward)', () => {
    expect(reconcileMaxTokens(8_000, 5_000)).toBe(5_000);
    expect(reconcileMaxTokens(5_000, 8_000)).toBe(5_000);
  });

  it('returns undefined when either side is absent (caller applies its own fallback)', () => {
    expect(reconcileMaxTokens(8_000, undefined)).toBeUndefined();
    expect(reconcileMaxTokens(undefined, 8_000)).toBeUndefined();
    expect(reconcileMaxTokens(null, null)).toBeUndefined();
  });
});

// 【補足】モデルカタログ（ファイル先頭でモックした固定エントリ）と組み込みテーブルの優先順位の確認。
describe('models.dev catalog', () => {
  // 【補足】カタログにあるモデルはテーブルより先にカタログ値を使う。ただしカタログ由来の出力上限は
  // 「明示的な上限」ではない（ユーザーの max_tokens 指定を制限しない）ので hasExplicitOutputLimit は false。
  it('takes limits from the catalog before the regex tables', () => {
    expect(tokenLimit('catalog-model', 'input')).toBe(123_456);
    expect(tokenLimit('catalog-model', 'output')).toBe(7_890);
    expect(knownTokenLimit('catalog-model', 'output')).toBe(7_890);
    expect(hasExplicitOutputLimit('catalog-model')).toBe(false);
  });

  // 【補足】カタログに context だけがある場合、入力はカタログ値、出力はテーブル（Qwen 既定 32K）から取ること。
  it('falls back per field when the catalog entry is partial', () => {
    expect(tokenLimit('qwen-catalog-context-only', 'input')).toBe(50_000);
    expect(tokenLimit('qwen-catalog-context-only', 'output')).toBe(32_768);
    expect(hasExplicitOutputLimit('qwen-catalog-context-only')).toBe(true);
  });

  it('lets a curated row on the other spelling outrank the catalog output', () => {
    // OUTPUT_PATTERNS is written against one spelling of a version while the
    // catalog commits both, so the spelling no row names fell through to
    // models.dev's unadjusted `output` (131,072) and outranked the 16,384
    // `/^glm-4\.7/` pins its twin to. `hasExplicitOutputLimit` reads the same
    // rule, or a limit this curated would not clamp an explicit max_tokens.
    // OUTPUT_PATTERNS は版数の一方の綴りに対して書かれているが、カタログは両方の綴りを登録しているため、
    // どの行にも書かれていない綴りは models.dev の未調整の `output`（131,072）に落ち、双子の綴りを
    // 16,384 に固定する `/^glm-4\.7/` より優先されていた。`hasExplicitOutputLimit` も同じ規則を読む。
    // そうでないと、これほど厳選した上限が明示的な max_tokens を制限しなくなってしまう。
    expect(tokenLimit('glm-4-7', 'output')).toBe(16_384);
    expect(defaultOutputCeiling('glm-4-7')).toBe(16_384);
    expect(hasExplicitOutputLimit('glm-4-7')).toBe(true);
    // The twin is a fallback, not an override: `qwen3-8-max` keeps the 32,768
    // `/^qwen/` family row even though `qwen3.8-max` matches the more specific
    // `/^qwen3\.\d/` row at 65,536. That two-spelling gap predates the alias
    // pass (`/^qwen3\.\d/` has always been written dot-only) and closing it is
    // a curated-row decision, not something the fallback should settle.
    // 双子はフォールバックであって上書きではない: `qwen3.8-max` はより具体的な `/^qwen3\.\d/` の行（65,536）に
    // 一致するが、`qwen3-8-max` は 32,768 の `/^qwen/` ファミリー行のままである。この 2 つの綴りの差は
    // 別名処理より前からあり（`/^qwen3\.\d/` は昔からドット表記だけで書かれている）、それを埋めるのは
    // 厳選行の判断であって、フォールバックが決めることではない。
    expect(tokenLimit('qwen3-8-max', 'output')).toBe(32_768);
  });

  // 【補足】カタログのウィンドウが小さすぎる（MIN_AUTO_DETECTED_CONTEXT_WINDOW 未満、ここでは 5）場合は
  // エージェントループが動かないので無視し、テーブルの値を使うこと。
  it('ignores catalog windows too small for the agent loop', () => {
    expect(tokenLimit('qwen-catalog-tiny', 'input')).toBe(262_144);
  });

  // 【補足】カタログは正規化後の ID（接頭辞・大文字・タグを除いた 'catalog-model'）で引くこと。
  it('looks the catalog up by normalized id', () => {
    expect(tokenLimit('provider/Catalog-Model:free', 'input')).toBe(123_456);
  });

  it('keeps the regex tables and defaults for models the catalog lacks', () => {
    expect(tokenLimit('gpt-5', 'input')).toBe(272_000);
    expect(tokenLimit('unknown-model', 'input')).toBe(DEFAULT_TOKEN_LIMIT);
    expect(hasExplicitOutputLimit('unknown-model')).toBe(false);
  });
});
