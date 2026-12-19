import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const WWW = path.resolve('www');
function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

const docs = walk(WWW).filter(f => /\.(js|html|css)$/i.test(f));
const rel = f => path.relative(WWW, f).replace(/\\/g, '/');

test('no inline handlers/styles, no HTML string sinks, and CSP-compatible modules', async () => {
  const html = fs.readFileSync(path.join(WWW, 'index.html'), 'utf8');
  assert.equal(/<style[\s>]/i.test(html), false, 'no inline <style> blocks');
  assert.equal(/\son[a-z]+\s*=/i.test(html), false, 'no inline event handler attributes');
  assert.equal(/\sstyle\s*=/i.test(html), false, 'no inline style attributes');
  const scripts = [...html.matchAll(/<script\b([^>]*)>/gi)].map(m => m[1]);
  assert.ok(scripts.length >= 2);
  for (const attrs of scripts) assert.match(attrs, /\bsrc=/, 'every script must be external');
  for (const match of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
    const value = match[1];
    if (/^(https?:)?\/\//i.test(value) || value.startsWith('#') || value.startsWith('data:')) continue;
    const target = path.resolve(WWW, value.replace(/^\//, ''));
    assert.ok(fs.existsSync(target), `referenced asset exists: ${value}`);
  }
  for (const file of docs) {
    const text = fs.readFileSync(file, 'utf8');
    if (file.endsWith('.js')) {
      assert.equal(/\binnerHTML\b/.test(text), false, `${rel(file)} must not use innerHTML`);
      assert.equal(/\bouterHTML\b/.test(text), false, `${rel(file)} must not use outerHTML`);
      assert.equal(/\binsertAdjacentHTML\b/.test(text), false, `${rel(file)} must not use insertAdjacentHTML`);
      assert.equal(/\bdocument\.write\b/.test(text), false, `${rel(file)} must not use document.write`);
      assert.equal(/setAttribute\(\s*['"]on[a-z]+['"]/i.test(text), false, `${rel(file)} must not set inline handlers`);
    }
  }
});

test('browser modules import cleanly and stay within gzip budgets', async () => {
  const jsFiles = walk(path.join(WWW, 'js')).filter(f => f.endsWith('.js'));
  let totalJsGzip = 0;
  for (const file of jsFiles) totalJsGzip += zlib.gzipSync(fs.readFileSync(file)).length;
  const cssFiles = walk(path.join(WWW, 'styles')).filter(f => f.endsWith('.css'));
  let totalCssGzip = 0;
  for (const file of cssFiles) totalCssGzip += zlib.gzipSync(fs.readFileSync(file)).length;
  assert.ok(totalJsGzip < 300 * 1024, `JS gzip ${totalJsGzip} bytes must stay under 300KB`);
  assert.ok(totalCssGzip < 60 * 1024, `CSS gzip ${totalCssGzip} bytes must stay under 60KB`);

  const importable = jsFiles.filter(f => !/(?:^|[\\/])(theme-boot|main)\.js$/.test(f));
  for (const file of importable) {
    await import(new URL(`file:///${file.replace(/\\/g, '/')}`).href);
  }
});

test('i18n dictionaries have identical keys and cover every literal t() key', async () => {
  const { DICTIONARIES } = await import('../www/js/i18n.js');
  const zh = new Set(Object.keys(DICTIONARIES['zh-CN']));
  const en = new Set(Object.keys(DICTIONARIES.en));
  assert.deepEqual([...zh].sort(), [...en].sort());
  assert.ok(zh.size >= 190);

  const used = new Set();
  for (const file of walk(path.join(WWW, 'js')).filter(f => f.endsWith('.js'))) {
    const text = fs.readFileSync(file, 'utf8');
    for (const match of text.matchAll(/\bt\(['"]([A-Za-z0-9_]+)['"]/g)) used.add(match[1]);
  }
  const missing = [...used].filter(key => !zh.has(key) || !en.has(key));
  assert.deepEqual(missing, []);
  for (const status of ['connecting', 'connected', 'reconnecting', 'disconnected', 'auth']) {
    assert.ok(zh.has(status) && en.has(status), `status key ${status} exists`);
  }
});

test('theme tokens meet AA contrast for essential text pairs', () => {
  const css = fs.readFileSync(path.join(WWW, 'styles/tokens.css'), 'utf8');
  function parseTheme(theme) {
    const match = css.match(new RegExp(`html\\[data-theme="${theme}"\\]\\s*\\{([\\s\\S]*?)\\}`));
    assert.ok(match, `theme block ${theme}`);
    const tokens = {};
    for (const line of match[1].split('\n')) {
      const m = line.match(/--([a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{6})/);
      if (m) tokens[m[1]] = m[2].toLowerCase();
    }
    return tokens;
  }
  function lum(hex) {
    const channels = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map(c => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)));
    return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  }
  function ratio(a, b) {
    const la = lum(a);
    const lb = lum(b);
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
  }
  for (const theme of ['light', 'dark']) {
    const tokens = parseTheme(theme);
    const pairs = [
      ['text', 'bg'], ['text', 'surface'], ['muted', 'bg'], ['muted', 'surface'],
      ['accent', 'surface'], ['on-accent', 'accent-solid'],
      ['own-bubble-text', 'own-bubble'], ['text', 'other-bubble'],
    ];
    for (const [fg, bg] of pairs) {
      assert.ok(tokens[fg] && tokens[bg], `${theme}: token ${fg}/${bg} present`);
      const value = ratio(tokens[fg], tokens[bg]);
      assert.ok(value >= 4.5, `${theme} ${fg} on ${bg} contrast ${value.toFixed(2)} < 4.5`);
    }
  }
});
