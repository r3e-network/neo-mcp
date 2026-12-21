import fs from 'fs';
import path from 'path';

const root = path.resolve(__dirname, '..', 'website');
const pages = new Map<string, string>();
for (const dir of ['', 'docs', 'examples']) {
  for (const file of fs.readdirSync(path.join(root, dir))) {
    if (!file.endsWith('.html')) continue;
    const route = '/' + path.posix.join(dir, file).replace(/(?:index)?\.html$/, '').replace(/\/$/, '');
    pages.set(route, fs.readFileSync(path.join(root, dir, file), 'utf8'));
  }
}

describe('static documentation website', () => {
  test.each(Array.from(pages.keys()))('%s has navigation and reachable local targets', route => {
    const html = pages.get(route)!;
    expect(html.match(/<h1\b/g)).toHaveLength(1);
    expect(html.match(/<main\b/g)).toHaveLength(1);
    expect(html).toContain('href="#main"');
    expect(html).toContain('aria-controls="site-links"');
    expect(html).toContain('id="site-links"');
    expect(html).toContain('href="/docs/getting-started"');
    expect(html).toContain('href="/examples"');
    expect(html).toContain('href="/docs/api"');
    expect(html).not.toMatch(/<style\b|onclick=|fonts\.googleapis/);

    const ids = Array.from(html.matchAll(/\bid="([^"]+)"/g), ([, id]) => id);
    expect(new Set(ids).size).toBe(ids.length);
    const missing = [];
    for (const [, link] of html.matchAll(/(?:href|src)="([^"]+)"/g)) {
      const target = new URL(link, 'https://local.invalid' + route);
      if (target.hostname !== 'local.invalid') continue;
      if (target.pathname.startsWith('/assets/')) {
        if (!fs.existsSync(path.join(root, target.pathname))) missing.push(link);
        continue;
      }
      const destination = pages.get(target.pathname);
      if (!destination || (target.hash && !destination.includes('id="' + target.hash.slice(1) + '"'))) {
        missing.push(link);
      }
    }
    expect(missing).toEqual([]);
  });

  test('the sitemap indexes each public page and redirects target real sections', () => {
    const sitemap = fs.readFileSync(path.join(root, 'sitemap.xml'), 'utf8');
    const indexed = Array.from(sitemap.matchAll(/<loc>([^<]+)<\/loc>/g), ([, href]) => new URL(href).pathname);
    expect(indexed.sort()).toEqual([...pages.keys()].filter(route => route !== '/404').sort());

    const config = fs.readFileSync(path.join(root, 'netlify.toml'), 'utf8');
    for (const [, route, id] of config.matchAll(/to = "(\/[^"#]*)#([^"]+)"/g)) {
      expect(pages.get(route)).toContain('id="' + id + '"');
    }
  });

  test('the first request works without a signer on the same network as setup', () => {
    const request = /<pre data-label="tools\/call parameters"><code>([\s\S]*?)<\/code>/;
    for (const route of ['/', '/docs/getting-started', '/examples', '/docs/api']) {
      const code = pages.get(route)!.match(request)![1].replace(/<[^>]+>/g, '');
      expect(JSON.parse(code)).toEqual({
        name: 'get_block_height',
        arguments: { chain: 'n3', network: 'testnet' },
      });
    }
    const setup = pages.get('/docs/getting-started')!;
    expect(setup).toContain('"NEO_NETWORK": "testnet"');
    expect(setup).toContain('127.0.0.1:3001/mcp');
    expect(setup).toContain('127.0.0.1:3000/api/blockchain/height');
  });
});
