import test from 'node:test';
import assert from 'node:assert/strict';
import { browserSite } from '../../scripts/browser-site.mjs';

test('browser builds accept one exact HTTPS origin and normalize a trailing slash', () => {
  assert.equal(browserSite('https://latex.example.org'), 'https://latex.example.org');
  assert.equal(browserSite('https://latex.example.org/'), 'https://latex.example.org');
  assert.equal(browserSite('https://latex.example.net'), 'https://latex.example.net');
});

test('browser builds reject insecure, broad, ambiguous and official origins', () => {
  for (const input of [
    '',
    'http://latex.example.org',
    'https://*.example.org',
    'https://latex.example.org:443',
    'https://user:password@latex.example.org',
    'https://latex.example.org/project',
    'https://latex.example.org/?q=1',
    'https://latex.example.org/#fragment',
    'https://127.0.0.1',
    'https://localhost',
    'https://other.localhost',
    'https://overleaf.com',
    'https://www.overleaf.com',
    'https://-bad.example.org',
    'https://bad..example.org',
  ])
    assert.throws(() => browserSite(input), undefined, input);
});
