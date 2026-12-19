import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_PORT } from '../www/js/protocol.js';

const ROOT = process.cwd();
const DOCS_DIR = path.join(ROOT, 'docs');
const docFiles = [
  path.join(ROOT, 'README.md'),
  ...fs.readdirSync(DOCS_DIR)
    .filter(name => name.endsWith('.md'))
    .sort()
    .map(name => path.join(DOCS_DIR, name)),
];

function slug(heading) {
  return heading
    .trim()
    .toLowerCase()
    .replace(/`([^`]*)`/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/[^\w\u4e00-\u9fff\- ]/g, '')
    .replace(/ /g, '-');
}

function headingSlugs(file) {
  const text = fs.readFileSync(file, 'utf8');
  return new Set([...text.matchAll(/^(#{1,6})\s+(.*)$/gm)].map(match => slug(match[2])));
}

function stripFencedCode(text) {
  return text.replace(/```[\s\S]*?```/g, '');
}

test('docs relative links and anchors resolve', () => {
  const cache = new Map();
  const getAnchors = file => {
    if (!cache.has(file)) cache.set(file, headingSlugs(file));
    return cache.get(file);
  };
  const broken = [];
  for (const file of docFiles) {
    const text = stripFencedCode(fs.readFileSync(file, 'utf8'));
    for (const match of text.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
      const target = match[1].trim().replace(/^<|>$/g, '');
      if (!target || /^(https?:|mailto:)/i.test(target)) continue;
      if (target.startsWith('#')) {
        if (!getAnchors(file).has(target.slice(1).toLowerCase())) {
          broken.push(`${path.relative(ROOT, file)} -> ${target} (missing anchor)`);
        }
        continue;
      }
      const [relativePath, fragment] = target.split('#');
      const resolved = path.resolve(path.dirname(file), decodeURIComponent(relativePath));
      if (!fs.existsSync(resolved)) {
        broken.push(`${path.relative(ROOT, file)} -> ${target} (missing file)`);
        continue;
      }
      if (fragment && resolved.endsWith('.md') && !getAnchors(resolved).has(fragment.toLowerCase())) {
        broken.push(`${path.relative(ROOT, file)} -> ${target} (missing anchor)`);
      }
    }
  }
  assert.deepEqual(broken, []);
});

test('README documents every server environment variable and default port', () => {
  const configSource = fs.readFileSync(path.join(ROOT, 'src/server/config.js'), 'utf8');
  const envNames = [...new Set(configSource.match(/XRELAY_[A-Z0-9_]+/g) || [])].sort();
  assert.ok(envNames.length >= 10, 'expected server environment variables in config.js');
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  for (const name of envNames) {
    assert.ok(readme.includes(`\`${name}\``), `README must document ${name}`);
  }
  const portLine = readme.split(/\r?\n/).find(line => line.includes('`XRELAY_PORT`'));
  assert.ok(portLine, 'README must have a XRELAY_PORT row');
  assert.ok(portLine.includes(`\`${DEFAULT_PORT}\``), `README default port must match DEFAULT_PORT (${DEFAULT_PORT})`);
});

test('package version stays consistent with lockfile', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[''].version, pkg.version);
});

test('license file matches package metadata and README', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.license, 'MIT');
  const license = fs.readFileSync(path.join(ROOT, 'LICENSE'), 'utf8');
  assert.match(license, /^MIT License\r?\n/);
  assert.match(license, /Permission is hereby granted, free of charge/);
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  assert.match(readme, /\[MIT License\]\(LICENSE\)/);
});
