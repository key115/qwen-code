import { describe, expect, it } from 'vitest';
import {
  applySandboxCspQuery,
  getMcpAppDisplay,
  resolveMcpAppSandboxUrl,
} from './McpApp';

// 【補足】このファイルの役割: McpApp.tsx の純粋なヘルパー関数（DOM 不要）を検証する単体テスト。
// - getMcpAppDisplay: ツール結果の display が MCP App（type: 'mcp_app'）として有効か判定する。
//   MessageList.tsx がメッセージ描画時に呼び、MCP App カードを出すかどうかを決める。
// - resolveMcpAppSandboxUrl: App の HTML を読み込む iframe 用サンドボックス URL を組み立てる。
//   ホスト（Web Shell）とサンドボックスを別オリジンにするのがセキュリティ上の要点。
// - applySandboxCspQuery: App が要求する CSP（Content Security Policy）を URL クエリに載せる。
// iframe を実際に描画する結合的なテストは McpApp.dom.test.tsx 側にある。
describe('MCP App host helpers', () => {
  // 【補足】必須フィールドがすべて揃った display は、そのまま型付きで返されること。
  it('recognizes a complete app display', () => {
    expect(
      getMcpAppDisplay({
        type: 'mcp_app',
        serverName: 'demo',
        resourceUri: 'ui://demo/app',
        html: '<main>Demo</main>',
        toolResult: { content: [] },
        toolArguments: {},
        fallbackText: 'Demo result',
      }),
    ).toMatchObject({ resourceUri: 'ui://demo/app' });
  });

  // 【補足】履歴の圧縮（compaction）で html や toolResult の中身が捨てられた display でも
  // 「MCP App である」と認識されること。認識できないとカード自体が消えてしまい、
  // 代替テキスト（fallbackText）すら表示できなくなる。
  it('recognizes compacted displays so the host can render fallbackText', () => {
    expect(
      getMcpAppDisplay({
        type: 'mcp_app',
        serverName: 'demo',
        resourceUri: 'ui://demo/app',
        html: '',
        toolResult: {},
        toolArguments: {},
        fallbackText: 'Demo result',
      }),
    ).toMatchObject({ fallbackText: 'Demo result', html: '' });
  });

  // 【補足】以下 resolveMcpAppSandboxUrl のテスト。第 1 引数がデーモン（バックエンド）のベース URL、
  // 第 2 引数がブラウザで開いている Web Shell の URL（＝ホストオリジン）。
  // ホストと同じオリジンになる場合は 127.0.0.1 → localhost のように別名へ切り替え、
  // 同一オリジン扱いによって App が親画面へアクセスできる事態を防ぐ。
  it('uses the daemon origin and swaps the hostname when needed', () => {
    expect(
      resolveMcpAppSandboxUrl(
        'http://127.0.0.1:4170',
        'http://127.0.0.1:4170/session/demo',
      ),
    ).toBe(
      'http://localhost:4170/mcp-app-sandbox?hostOrigin=http%3A%2F%2F127.0.0.1%3A4170',
    );
  });

  // 【補足】IPv6 ループバック [::1] でバインドしたデーモンでも、サンドボックス専用リスナーは
  // localhost で待ち受けるため、ホスト名を localhost に置き換えて到達可能にすること。
  it('swaps [::1] onto localhost so IPv6-only binds stay reachable', () => {
    expect(
      resolveMcpAppSandboxUrl(
        'http://[::1]:4170',
        'http://[::1]:4170/session/demo',
      ),
    ).toBe(
      'http://localhost:4170/mcp-app-sandbox?hostOrigin=http%3A%2F%2F%5B%3A%3A1%5D%3A4170',
    );
  });

  // 【補足】ホストが localhost でデーモンが [::1] の場合（もともと別オリジン）も、
  // デーモン側は localhost に寄せる。hostOrigin にはホスト側のオリジンがそのまま入る。
  it('aliases a cross-origin [::1] daemon onto localhost for CSP', () => {
    expect(
      resolveMcpAppSandboxUrl(
        'http://[::1]:4170',
        'http://localhost:4170/session/demo',
      ),
    ).toBe(
      'http://localhost:4170/mcp-app-sandbox?hostOrigin=http%3A%2F%2Flocalhost%3A4170',
    );
  });

  // 【補足】localhost 同士で同一オリジンでも 127.0.0.1 へは推測で切り替えない
  // （別名の候補を持つのは 127.0.0.1 と [::1] だけ）。
  // 【推測】127.0.0.1 は環境によってリッスンされていない可能性があり、推測で切り替えると
  // サンドボックスに到達できなくなるため。オリジン分離はサンドボックス側の仕組みに任せている。
  it('keeps a localhost sandbox on localhost instead of guessing 127.0.0.1', () => {
    expect(
      resolveMcpAppSandboxUrl(
        'http://localhost:4170',
        'http://localhost:4170/session/demo',
      ),
    ).toBe(
      'http://localhost:4170/mcp-app-sandbox?hostOrigin=http%3A%2F%2Flocalhost%3A4170',
    );
  });

  // 【補足】127.0.0.1 だけでなく 127.0.0.0/8 全体をループバックと判定し、
  // data モードに落とさず通常モードのまま使えること。
  it('keeps MCP App sandboxes available on the complete IPv4 loopback range', () => {
    expect(
      resolveMcpAppSandboxUrl(
        'http://127.0.0.2:4170',
        'http://127.0.0.2:4170/session/demo',
      ),
    ).toBe(
      'http://127.0.0.2:4170/mcp-app-sandbox?hostOrigin=http%3A%2F%2F127.0.0.2%3A4170',
    );
  });

  // 【補足】applySandboxCspQuery の上限チェック。Node の HTTP リクエスト行は既定で 16 KiB まで。
  // 手順:
  //  1. 小さな CSP は `csp=` クエリとして付くこと。
  //  2. 生の長さが 8192 を超える CSP は付けずに元の URL を返すこと。
  //  3. 生の JSON は 8192 未満でも、URL エンコード（"→%22 など）で膨らんで 16 KiB を超える
  //     ケースを作り、エンコード後の長さで判定していることを確認する。
  //     生の長さで判定していると、この URL を要求した時点でサーバーに拒否されてしまう。
  it('omits CSP from the sandbox URL when it would overflow the request line', () => {
    const sandboxUrl =
      'http://localhost:4170/mcp-app-sandbox?hostOrigin=http%3A%2F%2F127.0.0.1%3A4170';
    expect(applySandboxCspQuery(sandboxUrl, '{"connectDomains":[]}')).toContain(
      'csp=',
    );
    expect(applySandboxCspQuery(sandboxUrl, 'x'.repeat(8193))).toBe(sandboxUrl);
    const encodedOverflow = JSON.stringify({
      connectDomains: Array(680).fill('https://a'),
    });
    expect(encodedOverflow.length).toBeLessThan(8192);
    const encodedUrl = new URL(sandboxUrl);
    encodedUrl.searchParams.set('csp', encodedOverflow);
    expect(
      encodedUrl.pathname.length + encodedUrl.search.length,
    ).toBeGreaterThan(16 * 1024);
    expect(applySandboxCspQuery(sandboxUrl, encodedOverflow)).toBe(sandboxUrl);
  });

  // 【補足】HTTPS やリモートホストでは別ポート・別ホスト名によるオリジン分離ができないため
  // data モード（mode=data）になること。また、リバースプロキシ配下のパス接頭辞（/instance/42）を
  // 落とさないこと。相対パスのデーモン URL はホスト URL を基準に解決される。
  it('uses the existing HTTPS connection and preserves proxy path prefixes', () => {
    expect(
      resolveMcpAppSandboxUrl(
        'https://daemon.example.com/instance/42/',
        'https://host.example.com/session/1',
      ),
    ).toBe(
      'https://daemon.example.com/instance/42/mcp-app-sandbox?hostOrigin=https%3A%2F%2Fhost.example.com&mode=data',
    );
    expect(
      resolveMcpAppSandboxUrl(
        '/instance/42',
        'https://host.example.com/session/1',
      ),
    ).toBe(
      'https://host.example.com/instance/42/mcp-app-sandbox?hostOrigin=https%3A%2F%2Fhost.example.com&mode=data',
    );
  });

  // 【補足】第 3 引数 dataMode=true（単一ポートしか使えない場合のフォールバック）では、
  // 別名ホストへの置き換えを行わず、到達できると分かっているホスト名をそのまま使うこと。
  it('keeps the reachable hostname for a single-port fallback', () => {
    expect(
      resolveMcpAppSandboxUrl(
        'http://127.0.0.1:4170/prefix',
        'http://127.0.0.1:4170/',
        true,
      ),
    ).toBe(
      'http://127.0.0.1:4170/prefix/mcp-app-sandbox?hostOrigin=http%3A%2F%2F127.0.0.1%3A4170&mode=data',
    );
  });

  // 【補足】it.each は配列の各要素で同じテストを繰り返す（JUnit の @ParameterizedTest 相当）。
  // http(s) 以外のスキームや、認証情報（user:secret@）を含む URL は undefined を返し、
  // iframe に読み込ませないこと（認証情報の漏えいや任意スキームの実行を防ぐ）。
  it.each([
    'data:text/html,x',
    'file:///tmp/app',
    'https://user:secret@example.com',
  ])('rejects invalid daemon URLs %s', (url) => {
    expect(
      resolveMcpAppSandboxUrl(url, 'https://host.example.com'),
    ).toBeUndefined();
  });
});
