import { describe, expect, it } from 'vitest';
import { parseWebPreviewUrl, webPreviewDocument } from './web-preview';

// 【補足】このファイルの役割: web-preview.ts の純粋関数（parseWebPreviewUrl / webPreviewDocument）の単体テスト。
// Web プレビューは任意の URL を iframe で表示する機能なので、セキュリティ上の境界が重要になる。
// ここでは主に次の 2 点を検証する:
// 1. 危険な URL（javascript: 等のスキーム、認証情報入り URL、Web Shell 自身やデーモン（daemon）の
//    origin を別名で指す URL）を確実に拒否すること。
// 2. iframe に入れるラッパー HTML が CSP・sandbox・referrer 制御を正しく含み、タイトル等がエスケープされること。
// 呼び出し側の実装は WebPreviewPanel.tsx。DOM 描画は不要なので React Testing Library は使っていない。

describe('web preview URLs', () => {
  // 【補足】共通ヘルパー。Web Shell の URL を https://shell.example、デーモンを http://localhost:4170 と
  // 仮定して parseWebPreviewUrl を呼ぶ。以降のテストはこの 2 つの origin を「保護対象」とみなす。
  const parse = (value: string) =>
    parseWebPreviewUrl(value, 'https://shell.example', 'http://localhost:4170');

  // 【補足】正常系: 開発サーバー（localhost:3000）のパス・クエリ・フラグメントが欠けずに保持されること、
  // 前後の空白が trim されること、外部ホストの origin がそのまま使えることを確認する。
  it('preserves the development route, search, and fragment', () => {
    expect(
      parse(' http://localhost:3000/settings?theme=dark#card ')?.href,
    ).toBe('http://localhost:3000/settings?theme=dark#card');
    expect(parse('https://preview.example/app')?.origin).toBe(
      'https://preview.example',
    );
  });

  // 【補足】it.each は JUnit の @ParameterizedTest に相当し、配列の各値で同じテストを繰り返す（%s に値が入る）。
  // 拒否されるべき入力の例:
  // - javascript:/data:/file: スキーム、相対パス、スキームなし（XSS やローカルファイル参照の防止）
  // - user:password 入り URL（認証情報の漏洩防止）
  // - Web Shell 自身（shell.example。http/https 両方、末尾ドット付きも）への読み込み
  // - デーモン（ポート 4170）を 127.x / 0.0.0.0 / host.docker.internal / *.localhost / 末尾ドット等の
  //   別名で指す URL（同じマシンを指す別名で保護をすり抜けられないこと）
  // - IPv6 リテラル、ワイルドカード、CSP を壊すような文字（`;` や `'`）を含むホスト名
  it.each([
    'javascript:alert(1)',
    'data:text/html,hello',
    'file:///tmp/index.html',
    '/relative',
    'localhost:3000',
    'https://user:password@preview.example',
    'https://shell.example/path',
    'http://shell.example/path',
    'http://localhost:4170/path',
    'http://127.0.0.1:4170/path',
    'http://127.12.0.3:4170/path',
    'http://0.0.0.0:4170/path',
    'http://host.docker.internal:4170/path',
    'http://x.localhost:4170/path',
    'http://localhost.:4170/path',
    'https://shell.example./path',
    'http://[::1]:3000',
    'http://*.example',
    "http://example;script-src'unsafe-inline'",
  ])('rejects unsafe or unsupported URL %s', (value) => {
    expect(parse(value)).toBeUndefined();
  });

  // 【補足】デーモン側が localhost 以外の別名（127.0.0.1 等）で設定されていても、
  // 入力 'http://localhost:4170' が同一マシン・同一ポートとして拒否されることを確認する。
  // 一方、同じループバックでも別ポート（3000）の開発サーバーは許可される（過剰に拒否しないこと）。
  it.each([
    '127.0.0.1',
    '0.0.0.0',
    '[::1]',
    'host.docker.internal',
    'x.localhost',
  ])('protects a daemon configured as %s', (host) => {
    expect(
      parseWebPreviewUrl(
        'http://localhost:4170',
        'https://shell.example',
        `http://${host}:4170`,
      ),
    ).toBeUndefined();
    expect(parse('http://127.0.0.1:3000')?.port).toBe('3000');
  });

  // 【補足】ループバックの別名でも「別ポート」や「デーモンが LAN 上の別ホスト（192.168.1.2）にある場合」は
  // 保護対象と衝突しないので許可され、ホスト名も書き換えられずに返ることを確認する。
  it('preserves other ports and unrelated LAN origins for loopback aliases', () => {
    for (const host of ['host.docker.internal', 'x.localhost']) {
      expect(parse(`http://${host}:3000`)?.port).toBe('3000');
      expect(
        parseWebPreviewUrl(
          `http://${host}:4170`,
          'https://shell.example',
          'http://192.168.1.2:4170',
        )?.hostname,
      ).toBe(host);
    }
  });

  // 【補足】保護対象側（shellUrl / daemonUrl）が末尾ドット付き（"shell.example."）で渡されても
  // 正規化され、ドットなしの入力 URL と同一 origin として拒否されることを確認する。
  it('protects shell and daemon hosts written with trailing dots', () => {
    expect(
      parseWebPreviewUrl(
        'https://shell.example/path',
        'https://shell.example./',
        'http://localhost:4170',
      ),
    ).toBeUndefined();
    expect(
      parseWebPreviewUrl(
        'http://daemon.example:4170/path',
        'https://shell.example',
        'http://daemon.example.:4170',
      ),
    ).toBeUndefined();
  });

  // 【補足】CSP の http ソース指定は https へのアップグレードも許してしまうため、
  // http で入力された URL を https 化した版がデーモン（https://daemon.example:4170）と一致する場合も拒否されること。
  it('rejects a non-default-port HTTPS upgrade into the daemon', () => {
    expect(
      parseWebPreviewUrl(
        'http://daemon.example:4170',
        'https://shell.example',
        'https://daemon.example:4170',
      ),
    ).toBeUndefined();
  });

  // 【補足】デーモンが https://localhost:4170 の場合、ループバック別名経由の http / https どちらの入力も拒否されること。
  it.each(['host.docker.internal', 'x.localhost'])(
    'protects an HTTPS daemon from %s aliases and HTTP upgrades',
    (host) => {
      for (const protocol of ['http', 'https']) {
        expect(
          parseWebPreviewUrl(
            `${protocol}://${host}:4170/path`,
            'https://shell.example',
            'https://localhost:4170',
          ),
        ).toBeUndefined();
      }
    },
  );

  // 【補足】webPreviewDocument が生成するラッパー HTML の検証:
  // 1. CSP の frame-src が対象 origin に固定され、script-src 'none' でスクリプトが禁止されている
  // 2. URL（& を含む）とタイトル（" や <script> を含む）が HTML エスケープされている（属性値インジェクション防止）
  // 3. CSP の meta タグが iframe より前にある（後にあると iframe 読み込み時に効かない）
  // 4. sandbox は scripts / same-origin / forms のみで、ポップアップやトップレベル遷移は許可しない
  // 5. referrer を送らない設定が iframe 属性と meta の両方にある
  it('pins the child origin before loading escaped application markup', () => {
    const document = webPreviewDocument(
      new URL('https://preview.example/?a=1&b=2'),
      'Preview "app" <script>',
    );
    expect(document).toContain('frame-src https://preview.example;');
    expect(document).toContain("script-src 'none'");
    expect(document).toContain('src="https://preview.example/?a=1&amp;b=2"');
    expect(document).toContain('Preview &quot;app&quot; &lt;script&gt;');
    expect(document.indexOf('Content-Security-Policy')).toBeLessThan(
      document.indexOf('<iframe'),
    );
    expect(document).toContain(
      'sandbox="allow-scripts allow-same-origin allow-forms"',
    );
    expect(document).toContain('referrerpolicy="no-referrer"');
    expect(document).toContain('<meta name="referrer" content="no-referrer">');
    expect(document).not.toContain('allow-popups');
    expect(document).not.toContain('allow-top-navigation');
    expect(document).not.toContain('<script>');
  });
});
