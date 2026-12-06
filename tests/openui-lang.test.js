'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  OpenUiParseError,
  extractOpenUiBlocks,
  hasOpenUiBlocks,
  parseProgram,
  splitOpenUiSegments,
} = require('../service/lib/openui-lang');

test('extracts openui-lang blocks and keeps the remaining text', () => {
  const result = extractOpenUiBlocks([
    'Before',
    '```openui-lang',
    'root = Text("Hello");',
    '```',
    'Middle',
    '```openui-lang',
    'root = Badge("Two");',
    '```',
    'After',
  ].join('\n'));
  assert.equal(result.blocks.length, 2);
  assert.match(result.blocks[0], /Hello/);
  assert.match(result.blocks[1], /Two/);
  assert.equal(result.text, 'Before\n\nMiddle\n\nAfter');
  assert.equal(hasOpenUiBlocks('```openui-lang\nroot = Text("x");\n```'), true);
  assert.equal(hasOpenUiBlocks('plain'), false);
});

test('ignores empty blocks and supports a fence without a newline', () => {
  const empty = extractOpenUiBlocks('A\n```openui-lang\n\n```\nB');
  assert.deepEqual(empty.blocks, []);
  assert.equal(empty.text, 'A\n\nB');
  const inline = extractOpenUiBlocks('```openui-lang root = Text("x");```');
  assert.equal(inline.blocks.length, 1);
  assert.match(inline.blocks[0], /Text/);
});

test('parses nested components, references and objects', () => {
  const parsed = parseProgram(`
note = Text("a; b");
card = Card("Title", [note, Badge("live")]);
root = Stack([card, Table(["A", "B"], [["1", "2"]])]);
`);
  assert.equal(parsed.root.component, 'Stack');
  const card = parsed.root.args[0][0];
  assert.equal(card.component, 'Card');
  assert.equal(card.args[0], 'Title');
  assert.equal(card.args[1][0].component, 'Text');
  assert.equal(card.args[1][0].args[0], 'a; b');
  const table = parsed.root.args[0][1];
  assert.deepEqual(table.args[0], ['A', 'B']);
  assert.deepEqual(table.args[1], [['1', '2']]);
});

test('parses key/value objects, numbers and booleans', () => {
  const parsed = parseProgram('root = KeyValue([{label: "Tests", value: 346}, {label: "ok", value: true}]);');
  assert.deepEqual(parsed.root.args[0], [
    { label: 'Tests', value: 346 },
    { label: 'ok', value: true },
  ]);
});

test('parses newline-separated statements without semicolons and a root reference', () => {
  const parsed = parseProgram([
    'note = Text("first")',
    'card = Card("Title", [note, Badge("live")])',
    'root = card',
  ].join('\n'));
  assert.equal(parsed.root.component, 'Card');
  assert.equal(parsed.root.args[1][0].component, 'Text');
});

test('rejects a root reference to a missing statement', () => {
  assert.throws(
    () => parseProgram('root = missing'),
    (error) => error instanceof OpenUiParseError && /root component/.test(error.message),
  );
});

test('treats an unterminated fence as a block to the end and strips it', () => {
  const text = 'Before\n```openui-lang\nroot = Text("x")\n';
  assert.equal(hasOpenUiBlocks(text), true);
  const result = extractOpenUiBlocks(text);
  assert.deepEqual(result.blocks, ['root = Text("x")']);
  assert.equal(result.text, 'Before');
  const segments = splitOpenUiSegments(text);
  assert.equal(segments.length, 2);
  assert.equal(segments[0].block, false);
  assert.equal(segments[1].block, true);
  assert.match(segments[1].text, /root = Text\("x"\)/);
});

test('rejects a missing root, malformed statements and cycles', () => {
  assert.throws(() => parseProgram('a = Text("x");'), (error) => error instanceof OpenUiParseError);
  assert.throws(() => parseProgram('root = Text("x"'), (error) => error instanceof OpenUiParseError);
  assert.throws(() => parseProgram('root = ;'), (error) => error instanceof OpenUiParseError);
  assert.throws(
    () => parseProgram('a = Stack([b]); b = Stack([a]); root = Stack([a]);'),
    (error) => error instanceof OpenUiParseError && /Cycle/.test(error.message),
  );
});
