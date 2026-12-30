// Unit tests for the scroll-sync helpers in src/pure.mjs. Run with `npm test`
// (`node --test`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { marked } from 'marked';
import { assignLines, monotonicPoints, interpolate, syncedScrollTop } from '../src/pure.mjs';

const lines = (md) => assignLines(marked.lexer(md)).filter((t) => t.type !== 'space');

test('assignLines gives each block its zero-based start and end line', () => {
  const md = '# Title\n\npara one\nstill one\n\n\n\n```js\na\n\nb\n```\n\n| a |\n|---|\n| 1 |\n\nlast';
  assert.deepEqual(
    lines(md).map((t) => [t.type, t.line, t.endLine]),
    [['heading', 0, 1], ['paragraph', 2, 4], ['code', 7, 12], ['table', 13, 16], ['paragraph', 17, 18]]
  );
});

test('assignLines reaches into lists and blockquotes', () => {
  const md = 'intro\n\n- one\n- two\n  - nested\n  - deeper\n\n- loose\n\n> quote\n>\n> second';
  const [, list, quote] = lines(md);
  assert.deepEqual(list.items.map((t) => t.line), [2, 3, 7]);
  const nested = list.items[1].tokens.find((t) => t.type === 'list');
  assert.deepEqual(nested.items.map((t) => t.line), [4, 5]);
  assert.deepEqual(quote.tokens.filter((t) => t.type === 'paragraph').map((t) => t.line), [9, 11]);
});

test('assignLines finds the right line after link definitions, html and comments', () => {
  const md = '[a]: https://example.com\n\n<div>\n\n**x**\n\n</div>\n\n<!-- c -->\n\n\n## End';
  const heading = lines(md).find((t) => t.type === 'heading');
  assert.equal(md.split('\n')[heading.line], '## End');
});

test('monotonicPoints sorts, keeps the lower of two on one line, and drops reversals', () => {
  const pts = [{ line: 4, y: 90 }, { line: 0, y: 0 }, { line: 2, y: 50 }, { line: 2, y: 60 }, { line: 3, y: 55 }];
  assert.deepEqual(monotonicPoints(pts), [{ line: 0, y: 0 }, { line: 2, y: 60 }, { line: 4, y: 90 }]);
});

test('interpolate reads between points in either direction and clamps outside them', () => {
  const pts = [{ line: 0, y: 0 }, { line: 10, y: 100 }, { line: 20, y: 500 }];
  assert.equal(interpolate(pts, 5, 'line', 'y'), 50);
  assert.equal(interpolate(pts, 300, 'y', 'line'), 15);
  assert.equal(interpolate(pts, -3, 'line', 'y'), 0);
  assert.equal(interpolate(pts, 99, 'line', 'y'), 500);
  assert.equal(interpolate([], 5, 'line', 'y'), 0);
});

// A 2000px source beside a 3000px destination whose extra 1000px (an image, say) all
// falls between lines 10 and 20.
const SRC = [{ line: 0, y: 0 }, { line: 100, y: 2000 }];
const DST = [{ line: 0, y: 0 }, { line: 10, y: 200 }, { line: 20, y: 1400 }, { line: 100, y: 3000 }];
const src = (scrollTop) => ({ scrollTop, scrollHeight: 2000, clientHeight: 400 });
const dst = { scrollTop: 0, scrollHeight: 3000, clientHeight: 400 };

test('syncedScrollTop puts the same source line at the top of both panes', () => {
  assert.equal(syncedScrollTop(src(0), dst, SRC, DST), 0);
  assert.equal(syncedScrollTop(src(200), dst, SRC, DST), 200);
  assert.equal(syncedScrollTop(src(400), dst, SRC, DST), 1400);
  assert.equal(syncedScrollTop(src(1000), dst, SRC, DST), 2000);
});

test('syncedScrollTop brings both panes to the bottom together', () => {
  assert.equal(syncedScrollTop(src(1600), dst, SRC, DST), 2600);
});

test('syncedScrollTop stays inside the destination and gives up on a fixed source', () => {
  assert.equal(syncedScrollTop(src(1000), { ...dst, scrollHeight: 300 }, SRC, DST), 0);
  assert.equal(syncedScrollTop({ scrollTop: 0, scrollHeight: 400, clientHeight: 400 }, dst, SRC, DST), null);
});
