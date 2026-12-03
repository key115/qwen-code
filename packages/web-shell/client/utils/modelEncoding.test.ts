import { describe, expect, it } from 'vitest';
import {
  encodeVisionModelForSetting,
  extractBareModelId,
  decodeVisionModelForPicker,
  resolveFastModelForPicker,
} from './modelEncoding';

// 【補足】このファイルの役割: utils/modelEncoding.ts のテスト。
// モデル ID には 2 つの表記がある:
//   - ACP 形式（画面のモデル選択ピッカーで使う）: "modelId(authType)" 例: "qwen-max(qwen-oauth)"
//   - 設定保存形式（core の設定ファイルで使う）: "authType:modelId" 例: "qwen-oauth:qwen-max"
//     カスタムエンドポイントの場合は末尾に "\0<baseUrl>"（NUL 文字区切り）が付く。
// App.tsx で、ビジョンモデル（画像対応モデル）や高速モデル（fast model）の設定を
// 保存するとき encode、ピッカーで選択状態を表示するとき decode / resolve する。
// 変換を誤ると「設定したモデルがピッカーで選択されていない」ように見える不具合になる。
// 方針: 想定形式に合わない入力は壊さずそのまま返す（pass through）。

describe('encodeVisionModelForSetting', () => {
  it('encodes standard ACP format', () => {
    expect(encodeVisionModelForSetting('qwen-max(qwen-oauth)')).toBe(
      'qwen-oauth:qwen-max',
    );
  });

  it('passes through non-ACP format unchanged', () => {
    expect(encodeVisionModelForSetting('plain-model')).toBe('plain-model');
  });

  it('passes through empty parens unchanged', () => {
    expect(encodeVisionModelForSetting('model()')).toBe('model()');
  });

  it('passes through colon-bearing IDs unchanged', () => {
    expect(encodeVisionModelForSetting('openai:gpt-4o')).toBe('openai:gpt-4o');
  });

  it('handles nested parentheses by matching outermost ACP pattern', () => {
    // The regex matches the outermost group: modelId(authType)
    // 正規表現は最も外側のグループ modelId(authType) にマッチする。
    // 【補足】正確には、/^(.+)\(([^()]+)\)$/ の (.+) が貪欲（greedy）なので、
    // 「末尾の括弧」が authType、それより前すべてが modelId になる（例: model(name) と extra）。
    expect(encodeVisionModelForSetting('model(name)(extra)')).toBe(
      'extra:model(name)',
    );
  });

  it('passes through already-encoded colon format unchanged', () => {
    // If someone somehow passes an already-encoded authType:modelId,
    // it should be left alone — not double-encoded.
    // 何かの拍子にエンコード済みの authType:modelId が渡されても、
    // 二重エンコードせずそのままにしておくべき。
    expect(encodeVisionModelForSetting('qwen-oauth:qwen-vl-max')).toBe(
      'qwen-oauth:qwen-vl-max',
    );
  });

  it('passes through malformed — bare authType only', () => {
    // '(authType)' has no modelId before the parens and no text
    // before the opening paren that can serve as group 1, so the
    // regex won't match and we get the input back unchanged.
    // '(authType)' は括弧の前に modelId がなく、グループ 1 になれる文字が開き括弧の前に存在しない。
    // そのため正規表現はマッチせず、入力がそのまま返る。
    expect(encodeVisionModelForSetting('(authType)')).toBe('(authType)');
  });

  it('passes through malformed — unclosed paren', () => {
    expect(encodeVisionModelForSetting('modelId(')).toBe('modelId(');
  });

  it('passes through malformed — double-parens inside', () => {
    expect(encodeVisionModelForSetting('a((b))')).toBe('a((b))');
  });

  it('passes through empty string unchanged', () => {
    expect(encodeVisionModelForSetting('')).toBe('');
  });
});

// 【補足】resolveFastModelForPicker: 保存値（"authType:modelId" ＋ 任意で "\0baseUrl"）から、
// ピッカーの候補一覧のうち該当する 1 件の id を探す。候補が一意に決まらない場合は保存値をそのまま返す。
// baseUrl の比較は URL を正規化（ホスト名の大文字小文字、クエリ・フラグメント・認証情報を除去）して行う。
// 検証ケース:
//   1. 同じ baseModelId 'shared' が 2 件あっても、baseUrl（大文字・クエリ違いを正規化）で b に一意に決まる
//   2. 一覧に存在しない baseUrl → 未解決（保存値のまま）
//   3. baseUrl なしで 'shared' が 2 件該当 → 曖昧なので未解決
//   4. 'unique' のように 1 件しか該当しなければ解決できる
//   5. 全候補が同じ公開 URL になる場合 → 曖昧なので未解決（取り違えを避ける）
describe('resolveFastModelForPicker', () => {
  it('matches an endpoint pin uniquely and leaves missing or ambiguous pins unresolved', () => {
    const models = [
      {
        id: 'qwen-route:v1:a',
        baseModelId: 'shared',
        authType: 'openai',
        baseUrl: 'https://first.example/v1',
      },
      {
        id: 'qwen-route:v1:b',
        baseModelId: 'shared',
        authType: 'openai',
        baseUrl: 'https://second.example/v1?token=value#fragment',
      },
      { id: 'unique(openai)', baseModelId: 'unique', authType: 'openai' },
    ];
    expect(
      resolveFastModelForPicker(
        'openai:shared\0https://SECOND.example/v1',
        models,
      ),
    ).toBe('qwen-route:v1:b');
    const missing = 'openai:shared\0https://removed.example/v1';
    expect(resolveFastModelForPicker(missing, models)).toBe(missing);
    expect(resolveFastModelForPicker('openai:shared', models)).toBe(
      'openai:shared',
    );
    expect(resolveFastModelForPicker('unique', models)).toBe('unique(openai)');
    const samePublicEndpoint = models.map((model) => ({
      ...model,
      baseUrl: 'https://second.example/v1',
    }));
    const ambiguous = 'openai:shared\0https://second.example/v1';
    expect(resolveFastModelForPicker(ambiguous, samePublicEndpoint)).toBe(
      ambiguous,
    );
  });
});

describe('extractBareModelId', () => {
  it('extracts bare model ID from ACP format', () => {
    expect(extractBareModelId('qwen-max(qwen-oauth)')).toBe('qwen-max');
  });

  it('passes through non-ACP format unchanged', () => {
    expect(extractBareModelId('plain-model')).toBe('plain-model');
  });

  it('passes through empty parens unchanged', () => {
    // The regex requires at least one char in each capture group,
    // so '()' does not match and passes through.
    // 正規表現は各キャプチャグループに最低 1 文字を要求するので、'()' はマッチせずそのまま返る。
    expect(extractBareModelId('()')).toBe('()');
  });
});

describe('decodeVisionModelForPicker', () => {
  it('decodes authType:modelId back to ACP format', () => {
    expect(decodeVisionModelForPicker('qwen-oauth:qwen-max')).toBe(
      'qwen-max(qwen-oauth)',
    );
  });

  it('handles colon-bearing model IDs — splits on first colon only', () => {
    expect(decodeVisionModelForPicker('openai:gpt-4o:online')).toBe(
      'gpt-4o:online(openai)',
    );
  });

  it('passes through values without a colon', () => {
    expect(decodeVisionModelForPicker('plain-model')).toBe('plain-model');
  });

  it('passes through ACP-formatted values unchanged', () => {
    expect(decodeVisionModelForPicker('qwen-max(qwen-oauth)')).toBe(
      'qwen-max(qwen-oauth)',
    );
  });

  it('passes through empty string unchanged', () => {
    expect(decodeVisionModelForPicker('')).toBe('');
  });

  it('passes through leading-colon malformed input', () => {
    // colonIdx === 0, which is not > 0, so passthrough
    // コロンの位置が 0（authType が空）で「> 0」を満たさないため、そのまま返る。
    expect(decodeVisionModelForPicker(':modelId')).toBe(':modelId');
  });

  // 【補足】CLI はカスタムエンドポイントのモデルを "authType:modelId\0baseUrl" で保存するため、
  // ピッカー表示用に戻す前に \0 以降を取り除く。
  it('strips \\0baseUrl suffix before decoding', () => {
    expect(
      decodeVisionModelForPicker(
        'qwen-oauth:qwen-vl-max\0https://api.example.com',
      ),
    ).toBe('qwen-vl-max(qwen-oauth)');
  });

  it('handles colon-bearing ID with \\0baseUrl suffix', () => {
    expect(
      decodeVisionModelForPicker(
        'openai:gpt-4o:online\0https://api.openai.com',
      ),
    ).toBe('gpt-4o:online(openai)');
  });

  it('passes through bare ID with \\0baseUrl suffix but no colon', () => {
    expect(
      decodeVisionModelForPicker('plain-model\0https://api.example.com'),
    ).toBe('plain-model');
  });
});

// 【補足】保存 → 読み込みで元の ACP 形式に戻ること（往復一致）。
// コロンを含むモデル ID でも、decode が最初のコロンだけで分割するので壊れない。
describe('round-trip: encode then decode', () => {
  it('preserves the original ACP format', () => {
    const original = 'qwen-vl-max(qwen-oauth)';
    const encoded = encodeVisionModelForSetting(original);
    const decoded = decodeVisionModelForPicker(encoded);
    expect(decoded).toBe(original);
  });

  it('preserves colon-bearing IDs after round-trip', () => {
    const original = 'gpt-4o:new-model(openai)';
    const encoded = encodeVisionModelForSetting(original);
    const decoded = decodeVisionModelForPicker(encoded);
    expect(decoded).toBe(original);
  });
});
