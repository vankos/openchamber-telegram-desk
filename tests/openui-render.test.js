'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { renderOpenUiProgram } = require('../service/lib/openui-render');

test('renders common components as safe HTML', () => {
  const html = renderOpenUiProgram(`
root = Card("Release", [
  Text("**bold** and <script>alert(1)</script>"),
  KeyValue([{label: "Live", value: "0.9.2"}]),
  Table(["A", "B"], [["1", "2"]]),
  Progress("Tests", 346, 346),
  Steps([{title: "Parse", status: "done"}, {title: "Render", status: "current"}]),
  Choice("scope", ["All", "Narrow"], "Scope"),
  Input("note", "Note", "Write a note"),
  Button("Open", "primary", "open")
]);
`);
  assert.match(html, /class="card"/);
  assert.match(html, /<strong>bold<\/strong>/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script\b/i);
  assert.match(html, /Content-Security-Policy/);
  assert.match(html, /default-src 'none'/);
  assert.match(html, /class="kv-row"/);
  assert.match(html, /<table>/);
  assert.match(html, /class="progress-bar"/);
  assert.match(html, /status-done/);
  assert.match(html, /class="choice"/);
  assert.match(html, /class="input"/);
  assert.match(html, /class="button primary"/);
});

test('renders tabs, details, charts and the light theme', () => {
  const html = renderOpenUiProgram(`
root = Stack([
  Tabs([Tab("One", [Text("first")]), Tab("Two", [Text("second")])]),
  Details("More", [Text("inside")]),
  BarChart(["A", "B"], [Series("S", [1, 3])]),
  LineChart(["A", "B"], [Series("S", [1, 3])])
]);
`, { theme: 'light' });
  assert.match(html, /class="tab-row"/);
  assert.match(html, /first/);
  assert.doesNotMatch(html, /second/);
  assert.match(html, /<details class="details" open>/);
  assert.match(html, /<svg class="chart"/);
  assert.match(html, /color-scheme:light/);
  assert.match(html, /--bg:#f4f6f9/);
});

test('unknown components degrade to a safe label instead of failing', () => {
  const html = renderOpenUiProgram('root = Mystery("x", [Text("inside")]);');
  assert.match(html, /class="unknown"/);
  assert.match(html, /Mystery/);
});
