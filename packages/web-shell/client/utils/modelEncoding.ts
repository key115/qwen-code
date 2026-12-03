/**
 * Encodes a model ID from ACP format (modelId(authType)) to storage format
 * (authType:modelId). Core's resolveVisionModelSelection() expects this format.
 * If the input is not in ACP format, returns it unchanged.
 *
 * 日本語
 * モデル ID を ACP 形式（modelId(authType)）から設定保存用の形式（authType:modelId）に変換する。
 * core の resolveVisionModelSelection() はこの形式を前提としている。
 * 入力が ACP 形式でなければそのまま返す。
 *
 * 【補足】このファイルの役割: モデル ID の 2 つの表記を相互変換する。
 * - ACP 形式: "qwen3-vl(openai)"。ACP（Agent Client Protocol: デーモンとクライアント間の通信規約）で
 *   モデル一覧・選択に使われる。
 * - 設定保存形式: "openai:qwen3-vl"。settings.json の visionModel / fastModel などに保存される。
 * 主な呼び出し元: App.tsx（ビジョンモデル・高速モデルの設定画面）。
 */
export function encodeVisionModelForSetting(modelId: string): string {
  const match = modelId.match(/^(.+)\(([^()]+)\)$/);
  return match ? `${match[2]}:${match[1]}` : modelId;
}

// 【補足】ACP 形式から "(authType)" を除いた素のモデル ID を返す（例: "qwen3-vl(openai)" → "qwen3-vl"）。
export function extractBareModelId(modelId: string): string {
  const match = modelId.match(/^(.+)\(([^()]+)\)$/);
  return match ? match[1] : modelId;
}

/**
 * Decodes a stored model ID from authType:modelId format back to ACP format
 * (modelId(authType)). Used for picker comparison where model IDs are in ACP
 * format. Splits on the first colon — safe for colon-bearing model IDs
 * (e.g., 'openai:gpt-4o:online' → 'gpt-4o:online(openai)').
 * If the input has no colon, returns it unchanged.
 *
 * 日本語
 * authType:modelId 形式で保存されたモデル ID を ACP 形式（modelId(authType)）に戻す。
 * モデル ID が ACP 形式になっているモデル選択（picker）での比較に使う。最初のコロンで分割するので、
 * コロンを含むモデル ID でも安全（例: 'openai:gpt-4o:online' → 'gpt-4o:online(openai)'）。
 * コロンがなければそのまま返す。
 */
export function decodeVisionModelForPicker(storedValue: string): string {
  // CLI stores custom-endpoint vision models as authType:modelId\0baseUrl.
  // Strip the \0 suffix before decoding to ACP format.
  // CLI はカスタムエンドポイントのビジョンモデルを authType:modelId\0baseUrl の形で保存する。
  // ACP 形式に戻す前に \0（NUL 文字）以降を取り除く。
  const nullIdx = storedValue.indexOf('\0');
  const selector = nullIdx >= 0 ? storedValue.slice(0, nullIdx) : storedValue;
  const colonIdx = selector.indexOf(':');
  if (colonIdx > 0) {
    return `${selector.slice(colonIdx + 1)}(${selector.slice(0, colonIdx)})`;
  }
  return selector;
}

// 【補足】保存済みの高速モデル（fast model）設定値から、モデル選択の一覧上の該当モデル ID を探す。
// 手順:
// 1. 保存値を "selector\0baseUrl" に分割する（baseUrl はカスタムエンドポイントの場合のみ）。
// 2. 各モデルについて、"authType:素の ID"・素の ID・ACP 形式 ID のいずれかが selector と一致し、
//    かつ baseUrl 指定があれば URL も一致するものを集める。
//    URL 比較では認証情報・クエリ・フラグメントを除いて正規化する（秘密情報の有無で不一致にしないため）。
// 3. ちょうど 1 件に絞れたときだけその ID を返す。0 件や曖昧（複数件）なら保存値をそのまま返す。
export function resolveFastModelForPicker(
  storedValue: string,
  models: readonly {
    id: string;
    baseModelId?: string;
    authType?: string;
    baseUrl?: string;
  }[],
): string {
  const [selector, baseUrl] = storedValue.split('\0');
  const normalizeUrl = (url: string) => {
    try {
      const parsed = new URL(url);
      parsed.username = '';
      parsed.password = '';
      parsed.search = '';
      parsed.hash = '';
      return parsed.href;
    } catch {
      return url;
    }
  };
  const matches = models.filter((model) => {
    const bareId = model.baseModelId ?? extractBareModelId(model.id);
    const qualified = model.authType
      ? `${model.authType}:${bareId}`
      : encodeVisionModelForSetting(model.id);
    return (
      (selector === qualified ||
        selector === bareId ||
        selector === model.id) &&
      (!baseUrl ||
        (model.baseUrl &&
          normalizeUrl(baseUrl) === normalizeUrl(model.baseUrl)))
    );
  });
  return matches.length === 1 ? matches[0]!.id : storedValue;
}
