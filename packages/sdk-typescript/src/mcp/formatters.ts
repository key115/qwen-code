/**
 * Tool result formatting utilities for MCP responses
 *
 * Converts various output types to MCP content blocks.
 *
 * 日本語
 * MCP レスポンス用のツール結果整形ユーティリティ。
 *
 * さまざまな型の出力を MCP のコンテンツブロック（content block）に変換する。
 *
 * 【補足】このファイルの役割: MCP のツール呼び出し結果（CallToolResult）は
 * `{ content: [{ type: 'text', text: '...' }, ...], isError?: boolean }` という形で返す決まりがある。
 * ここの関数は任意の値（文字列・数値・オブジェクト・Error など）をその形に詰め替える小さなヘルパー集。
 * 【注意】2026-12 時点ではこのファイルの関数はリポジトリ内のどこからも import されていない。
 * よく似た縮小版 src/daemon-mcp/formatters.ts（formatJsonResult / formatToolError のみ）が別にある。
 */

// 【補足】MCP のコンテンツブロックを表すユニオン型（union type）。
// `type` プロパティの値（'text' / 'image' / 'resource'）で種類を区別する「判別可能なユニオン
// （discriminated union）」で、Java なら sealed interface + 実装クラス 3 つに相当する。
// image の data は Base64 文字列、resource は URI で外部リソースを指す。

export type McpContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }
  | { type: 'resource'; uri: string; mimeType?: string; text?: string };

// 【補足】ツール結果の形。isError が true なら「ツールは動いたが失敗した」ことを LLM に伝える。
export interface ToolResult {
  content: McpContentBlock[];
  isError?: boolean;
}

// 【補足】任意の値を ToolResult に変換する汎用関数。型ごとの変換規則:
// 1. Error → message をテキストにし、isError: true を付ける
// 2. null / undefined → 空文字のテキスト
// 3. string / number / boolean → 文字列化したテキスト
// 4. オブジェクト・配列 → インデント 2 の JSON 文字列（循環参照などで失敗したら String() にフォールバック）
// 5. それ以外（bigint / symbol / function など）→ String() で文字列化
// 引数の型 unknown は「何が来るか分からない値」。any と違い、typeof 等で絞り込むまで操作できない。
export function formatToolResult(result: unknown): ToolResult {
  // Handle Error objects
  // Error オブジェクトの場合
  if (result instanceof Error) {
    return {
      content: [
        {
          type: 'text',
          text: result.message || 'Unknown error',
        },
      ],
      isError: true,
    };
  }

  // Handle null/undefined
  // null / undefined の場合
  if (result === null || result === undefined) {
    return {
      content: [
        {
          type: 'text',
          text: '',
        },
      ],
    };
  }

  // Handle string
  // 文字列の場合
  if (typeof result === 'string') {
    return {
      content: [
        {
          type: 'text',
          text: result,
        },
      ],
    };
  }

  // Handle number
  // 数値の場合
  if (typeof result === 'number') {
    return {
      content: [
        {
          type: 'text',
          text: String(result),
        },
      ],
    };
  }

  // Handle boolean
  // 真偽値の場合
  if (typeof result === 'boolean') {
    return {
      content: [
        {
          type: 'text',
          text: String(result),
        },
      ],
    };
  }

  // Handle object (including arrays)
  // オブジェクトの場合（配列を含む）
  if (typeof result === 'object') {
    try {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(result, null, 2),
          },
        ],
      };
    } catch {
      // JSON.stringify failed
      // JSON.stringify が失敗した場合（循環参照や BigInt を含むときに例外が投げられる）
      return {
        content: [
          {
            type: 'text',
            text: String(result),
          },
        ],
      };
    }
  }

  // Fallback: convert to string
  // 最終手段: 文字列に変換する
  return {
    content: [
      {
        type: 'text',
        text: String(result),
      },
    ],
  };
}

// 【補足】エラー（Error オブジェクトまたはメッセージ文字列）を isError: true の結果にする。
export function formatToolError(error: Error | string): ToolResult {
  const message = error instanceof Error ? error.message : error;

  return {
    content: [
      {
        type: 'text',
        text: message,
      },
    ],
    isError: true,
  };
}

// 【補足】テキスト 1 つだけの成功結果を作る。
export function formatTextResult(text: string): ToolResult {
  return {
    content: [
      {
        type: 'text',
        text,
      },
    ],
  };
}

// 【補足】データを整形済み JSON テキストとして返す。formatToolResult と違い、
// JSON.stringify の失敗（循環参照など）はそのまま例外として呼び出し元へ伝わる。
export function formatJsonResult(data: unknown): ToolResult {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
}

// 【補足】複数の結果を 1 つにまとめる。content は順番どおり連結し、
// どれか 1 つでも isError なら全体を isError: true にする（失敗を握りつぶさないため）。
export function mergeToolResults(results: ToolResult[]): ToolResult {
  const mergedContent: McpContentBlock[] = [];
  let hasError = false;

  for (const result of results) {
    mergedContent.push(...result.content);
    if (result.isError) {
      hasError = true;
    }
  }

  return {
    content: mergedContent,
    isError: hasError,
  };
}

// 【補足】値が McpContentBlock として正しい形かを実行時に検査する型ガード（type guard）。
// 戻り値型 `block is McpContentBlock` により、true が返った分岐では TypeScript が
// block を McpContentBlock 型として扱えるようになる（Java の instanceof 後のキャストを自動化したようなもの）。
// type ごとに必須フィールド（text / data+mimeType / uri）が文字列かを確認し、未知の type は false。
export function isValidContentBlock(block: unknown): block is McpContentBlock {
  if (!block || typeof block !== 'object') {
    return false;
  }

  const blockObj = block as Record<string, unknown>;

  if (!blockObj.type || typeof blockObj.type !== 'string') {
    return false;
  }

  switch (blockObj.type) {
    case 'text':
      return typeof blockObj.text === 'string';

    case 'image':
      return (
        typeof blockObj.data === 'string' &&
        typeof blockObj.mimeType === 'string'
      );

    case 'resource':
      return typeof blockObj.uri === 'string';

    default:
      return false;
  }
}
