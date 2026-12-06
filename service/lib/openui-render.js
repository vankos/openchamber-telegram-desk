'use strict';

const { parseProgram } = require('./openui-lang');

const DARK = {
  bg: '#111418',
  surface: '#181c22',
  surface2: '#20252d',
  text: '#e8ebf0',
  muted: '#9aa3b2',
  border: '#2b313b',
  primary: '#7f9fe8',
  success: '#62c18e',
  warning: '#d8b56a',
  danger: '#e07a7a',
  review: '#b49ae2',
};

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[char]));

const inlineMarkdown = (value) => {
  let out = escapeHtml(value);
  out = out.replace(/`([^`]+)`/g, '<code>$1</code>');
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/(^|[^*])\*([^*]+)\*/g, '$1<em>$2</em>');
  out = out.replace(/_([^_]+)_/g, '<em>$1</em>');
  out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2">$1</a>');
  return out.replace(/\n/g, '<br>');
};

const scalar = (value) => {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') {
    if (typeof value.label === 'string') return value.label;
    if (typeof value.title === 'string') return value.title;
    if (typeof value.value === 'string' || typeof value.value === 'number') return String(value.value);
    try { return JSON.stringify(value); } catch { return ''; }
  }
  return String(value);
};

const toneClass = (tone) => (['info', 'success', 'warning', 'error', 'review'].includes(String(tone)) ? ` tone-${tone}` : '');

const childrenHtml = (value) => {
  const list = Array.isArray(value) ? value : value === undefined || value === null ? [] : [value];
  return list.map((entry) => renderNode(entry)).join('');
};

const seriesList = (value) => {
  const list = Array.isArray(value) ? value : value === undefined || value === null ? [] : [value];
  const series = [];
  for (const entry of list) {
    if (entry?.component === 'Series') {
      series.push({ name: scalar(entry.args?.[0]), values: (entry.args?.[1] ?? []).map((item) => Number(scalar(item)) || 0) });
    } else if (entry && typeof entry === 'object' && Array.isArray(entry.values)) {
      series.push({ name: scalar(entry.name), values: entry.values.map((item) => Number(item) || 0) });
    }
  }
  return series;
};

const chartSvg = (labels, series, mode) => {
  const width = 680;
  const height = 190;
  const pad = 26;
  const values = series.flatMap((entry) => entry.values);
  const max = Math.max(1, ...values);
  const count = Math.max(1, labels.length);
  const step = (width - pad * 2) / count;
  const colors = [DARK.primary, DARK.success, DARK.warning, DARK.review];
  if (mode === 'line') {
    const lines = series.map((entry, index) => {
      const points = entry.values.map((value, item) => {
        const x = pad + step * item + step / 2;
        const y = height - pad - (Number(value) / max) * (height - pad * 2);
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      }).join(' ');
      return `<polyline fill="none" stroke="${colors[index % colors.length]}" stroke-width="2.5" points="${points}"/>`;
    }).join('');
    const dots = series.map((entry, index) => entry.values.map((value, item) => {
      const x = pad + step * item + step / 2;
      const y = height - pad - (Number(value) / max) * (height - pad * 2);
      return `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="3" fill="${colors[index % colors.length]}"/>`;
    }).join('')).join('');
    const axis = `<line x1="${pad}" y1="${height - pad}" x2="${width - pad}" y2="${height - pad}" stroke="${DARK.border}"/>`;
    const labelsHtml = labels.map((label, index) => `<text x="${pad + step * index + step / 2}" y="${height - 6}" text-anchor="middle" fill="${DARK.muted}" font-size="11">${escapeHtml(label)}</text>`).join('');
    return `<svg class="chart" viewBox="0 0 ${width} ${height}" role="img">${axis}${lines}${dots}${labelsHtml}</svg>`;
  }
  const barWidth = Math.max(4, Math.min(24, (step - 8) / Math.max(1, series.length)));
  const bars = series.map((entry, seriesIndex) => entry.values.map((value, item) => {
    const barHeight = (Number(value) / max) * (height - pad * 2);
    const x = pad + step * item + 4 + seriesIndex * barWidth;
    const y = height - pad - barHeight;
    return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barWidth}" height="${barHeight.toFixed(1)}" rx="2" fill="${colors[seriesIndex % colors.length]}"/>`;
  }).join('')).join('');
  const axis = `<line x1="${pad}" y1="${height - pad}" x2="${width - pad}" y2="${height - pad}" stroke="${DARK.border}"/>`;
  const labelsHtml = labels.map((label, index) => `<text x="${pad + step * index + step / 2}" y="${height - 6}" text-anchor="middle" fill="${DARK.muted}" font-size="11">${escapeHtml(label)}</text>`).join('');
  return `<svg class="chart" viewBox="0 0 ${width} ${height}" role="img">${axis}${bars}${labelsHtml}</svg>`;
};

function renderNode(node) {
  if (node === null || node === undefined) return '';
  if (Array.isArray(node)) return childrenHtml(node);
  if (typeof node !== 'object') return `<div class="text">${inlineMarkdown(scalar(node))}</div>`;
  const component = node.component || node;
  const args = Array.isArray(node.args) ? node.args : [];
  const arg = (index, fallback = undefined) => (args[index] === undefined ? fallback : args[index]);
  switch (component) {
    case 'Stack': return `<div class="stack">${childrenHtml(arg(0, []))}</div>`;
    case 'Row': return `<div class="row">${childrenHtml(arg(0, []))}</div>`;
    case 'Card': {
      const title = scalar(arg(0));
      return `<section class="card">${title ? `<div class="card-title">${inlineMarkdown(title)}</div>` : ''}${childrenHtml(arg(1, []))}</section>`;
    }
    case 'Tabs': {
      const tabs = Array.isArray(arg(0, [])) ? arg(0, []) : [];
      const labels = tabs.map((tab) => `<span class="tab">${escapeHtml(scalar(tab?.args?.[0]))}</span>`).join('');
      const panel = tabs[0] ? childrenHtml(tabs[0].args?.[1] ?? []) : '';
      return `<div class="tabs"><div class="tab-row">${labels}</div><div class="tab-panel">${panel}</div></div>`;
    }
    case 'Tab': return `<div class="stack">${childrenHtml(arg(1, []))}</div>`;
    case 'Details': return `<details class="details" open><summary>${escapeHtml(scalar(arg(0)))}</summary>${childrenHtml(arg(1, []))}</details>`;
    case 'Text': return `<div class="text">${inlineMarkdown(scalar(arg(0)))}</div>`;
    case 'Badge': return `<span class="badge${toneClass(arg(1))}">${escapeHtml(scalar(arg(0)))}</span>`;
    case 'Callout': {
      const text = scalar(arg(0));
      const tone = scalar(arg(1));
      const title = scalar(arg(2));
      return `<div class="callout${toneClass(tone)}">${title ? `<strong>${inlineMarkdown(title)}</strong>` : ''}<div>${inlineMarkdown(text)}</div></div>`;
    }
    case 'KeyValue': {
      const items = Array.isArray(arg(0, [])) ? arg(0, []) : [];
      return `<div class="kv">${items.map((entry) => `<div class="kv-row"><span class="kv-label">${escapeHtml(scalar(entry?.label ?? entry?.key))}</span><span class="kv-value">${inlineMarkdown(scalar(entry?.value ?? entry))}</span></div>`).join('')}</div>`;
    }
    case 'Table': {
      const columns = Array.isArray(arg(0, [])) ? arg(0, []) : [];
      const rows = Array.isArray(arg(1, [])) ? arg(1, []) : [];
      const head = columns.map((cell) => `<th>${inlineMarkdown(scalar(cell))}</th>`).join('');
      const body = rows.map((row) => `<tr>${(Array.isArray(row) ? row : [row]).map((cell) => `<td>${inlineMarkdown(scalar(cell))}</td>`).join('')}</tr>`).join('');
      return `<div class="table-wrap"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
    }
    case 'Stat': return `<div class="stat"><div class="stat-label">${escapeHtml(scalar(arg(0)))}</div><div class="stat-value${toneClass(arg(3))}">${escapeHtml(scalar(arg(1)))}</div>${arg(2) !== undefined ? `<div class="stat-delta${toneClass(arg(3))}">${escapeHtml(scalar(arg(2)))}</div>` : ''}</div>`;
    case 'Progress': {
      const value = Number(scalar(arg(1))) || 0;
      const max = Math.max(1, Number(scalar(arg(2))) || 100);
      const percent = Math.max(0, Math.min(100, (value / max) * 100));
      return `<div class="progress"><div class="progress-label"><span>${escapeHtml(scalar(arg(0)))}</span><span>${Math.round(percent)}%</span></div><div class="progress-track"><div class="progress-bar" style="width:${percent.toFixed(1)}%"></div></div></div>`;
    }
    case 'Steps': {
      const items = Array.isArray(arg(0, [])) ? arg(0, []) : [];
      return `<div class="steps">${items.map((entry, index) => {
        const status = entry?.status ? ` status-${escapeHtml(entry.status)}` : '';
        return `<div class="step${status}"><div class="step-dot">${index + 1}</div><div class="step-main"><div class="step-title">${inlineMarkdown(scalar(entry?.title ?? entry))}</div>${entry?.markdown ? `<div class="step-note">${inlineMarkdown(entry.markdown)}</div>` : ''}</div></div>`;
      }).join('')}</div>`;
    }
    case 'BarChart': return chartSvg((arg(0, []) || []).map(scalar), seriesList(arg(1, [])), 'bar');
    case 'LineChart': return chartSvg((arg(0, []) || []).map(scalar), seriesList(arg(1, [])), 'line');
    case 'Series': return '';
    case 'Choice': {
      const options = Array.isArray(arg(1, [])) ? arg(1, []) : [];
      const label = scalar(arg(2));
      return `<div class="field"><div class="field-label">${escapeHtml(label || scalar(arg(0)))}</div><div class="choices">${options.map((option) => {
        const text = scalar(option?.label ?? option);
        const description = option?.description ? `<span class="choice-desc">${inlineMarkdown(option.description)}</span>` : '';
        return `<span class="choice">${escapeHtml(text)}${description}</span>`;
      }).join('')}</div></div>`;
    }
    case 'Input': {
      const label = scalar(arg(1));
      const placeholder = scalar(arg(2));
      const multiline = arg(3) === true;
      const control = multiline
        ? `<div class="input multiline">${escapeHtml(placeholder || ' ')}</div>`
        : `<div class="input">${escapeHtml(placeholder || ' ')}</div>`;
      return `<div class="field"><div class="field-label">${escapeHtml(label || scalar(arg(0)))}</div>${control}</div>`;
    }
    case 'DateInput': return `<div class="field"><div class="field-label">${escapeHtml(scalar(arg(1)) || scalar(arg(0)))}</div><div class="input">${scalar(arg(3)) || (arg(2) ? 'YYYY-MM-DD HH:mm' : 'YYYY-MM-DD')}</div></div>`;
    case 'Slider': {
      const min = Number(scalar(arg(1))) || 0;
      const max = Number(scalar(arg(2))) || 100;
      const value = Number(scalar(arg(5))) || min;
      const percent = Math.max(0, Math.min(100, ((value - min) / Math.max(1, max - min)) * 100));
      return `<div class="field"><div class="field-label">${escapeHtml(scalar(arg(3)) || scalar(arg(0)))}</div><div class="slider"><div class="slider-track"><div class="slider-fill" style="width:${percent.toFixed(1)}%"></div><div class="slider-thumb" style="left:${percent.toFixed(1)}%"></div></div><div class="slider-value">${escapeHtml(scalar(value + (scalar(arg(6)) ? ` ${scalar(arg(6))}` : '')))}</div></div></div>`;
    }
    case 'Button': return `<span class="button ${scalar(arg(1)) === 'primary' ? 'primary' : ''}">${escapeHtml(scalar(arg(0)))}</span>`;
    default: {
      const body = args.map((entry) => scalar(entry)).filter(Boolean).join(' · ');
      return `<div class="unknown"><strong>${escapeHtml(component)}</strong>${body ? ` ${escapeHtml(body)}` : ''}</div>`;
    }
  }
}

const css = (theme) => `
:root{color-scheme:${theme === 'light' ? 'light' : 'dark'};--bg:${theme === 'light' ? '#f4f6f9' : DARK.bg};--surface:${theme === 'light' ? '#ffffff' : DARK.surface};--surface2:${theme === 'light' ? '#eef1f6' : DARK.surface2};--text:${theme === 'light' ? '#1e2430' : DARK.text};--muted:${theme === 'light' ? '#5f6b7d' : DARK.muted};--border:${theme === 'light' ? '#d6dce6' : DARK.border};--primary:${DARK.primary};--success:${DARK.success};--warning:${DARK.warning};--danger:${DARK.danger};--review:${DARK.review}}
*{box-sizing:border-box}html,body{margin:0;padding:0;background:var(--bg);color:var(--text);font:15px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Ubuntu,sans-serif}
body{padding:16px;width:720px;max-width:720px;overflow:hidden}
#openui{display:flex;flex-direction:column;gap:12px;min-height:1px}
.stack{display:flex;flex-direction:column;gap:10px;min-width:0}.row{display:flex;flex-wrap:wrap;gap:8px;min-width:0}
.card{background:var(--surface);border:1px solid var(--border);border-radius:10px;padding:14px;display:flex;flex-direction:column;gap:8px;min-width:0}
.card-title{font-size:16px;font-weight:650;line-height:1.3}.text{white-space:normal;overflow-wrap:anywhere}
.text code,.text strong,.text em{font:inherit}.text code{background:var(--surface2);border-radius:4px;padding:1px 4px;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:.9em}
.badge{display:inline-flex;align-items:center;height:22px;padding:0 8px;border:1px solid var(--border);border-radius:999px;background:var(--surface2);color:var(--muted);font-size:12px;font-weight:600;white-space:nowrap}
.tone-info{color:var(--primary);border-color:color-mix(in srgb,var(--primary) 40%,var(--border))}.tone-success{color:var(--success)}.tone-warning{color:var(--warning)}.tone-error{color:var(--danger)}.tone-review{color:var(--review)}
.callout{border:1px solid var(--border);border-left:3px solid var(--primary);border-radius:8px;background:var(--surface);padding:10px 12px;display:flex;flex-direction:column;gap:4px}
.callout.tone-success{border-left-color:var(--success)}.callout.tone-warning{border-left-color:var(--warning)}.callout.tone-error{border-left-color:var(--danger)}.callout.tone-review{border-left-color:var(--review)}
.kv{display:flex;flex-direction:column;gap:4px}.kv-row{display:grid;grid-template-columns:150px minmax(0,1fr);gap:10px;padding:3px 0;border-bottom:1px solid color-mix(in srgb,var(--border) 55%,transparent)}
.kv-row:last-child{border-bottom:0}.kv-label{color:var(--muted);font-size:13px}.kv-value{min-width:0;overflow-wrap:anywhere}
.table-wrap{overflow:hidden;border:1px solid var(--border);border-radius:8px}table{width:100%;border-collapse:collapse;font-size:13px}
th{background:var(--surface2);color:var(--muted);text-align:left;font-weight:600;padding:7px 9px;border-bottom:1px solid var(--border)}td{padding:7px 9px;border-bottom:1px solid color-mix(in srgb,var(--border) 55%,transparent);vertical-align:top}tr:last-child td{border-bottom:0}
.stat{display:flex;flex-direction:column;gap:2px}.stat-label{color:var(--muted);font-size:12px;text-transform:uppercase;letter-spacing:.06em}.stat-value{font-size:24px;font-weight:650;line-height:1.15}.stat-delta{font-size:12px;color:var(--muted)}
.progress{display:flex;flex-direction:column;gap:5px}.progress-label{display:flex;justify-content:space-between;color:var(--muted);font-size:12px}.progress-track{height:7px;border-radius:999px;background:var(--surface2);overflow:hidden}.progress-bar{height:100%;background:var(--primary);border-radius:999px}
.steps{display:flex;flex-direction:column;gap:6px}.step{display:flex;gap:8px;align-items:flex-start}.step-dot{flex:none;width:20px;height:20px;border-radius:50%;display:grid;place-items:center;background:var(--surface2);border:1px solid var(--border);color:var(--muted);font-size:11px;font-weight:700}
.step.status-done .step-dot{background:color-mix(in srgb,var(--success) 20%,var(--surface));border-color:var(--success);color:var(--success)}.step.status-current .step-dot{border-color:var(--primary);color:var(--primary)}.step.status-blocked .step-dot{border-color:var(--danger);color:var(--danger)}
.step-main{min-width:0}.step-title{font-weight:550}.step-note{color:var(--muted);font-size:13px}
.chart{width:100%;height:auto;background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:4px}
.tabs{display:flex;flex-direction:column;gap:8px}.tab-row{display:flex;gap:2px;border-bottom:1px solid var(--border)}.tab{padding:5px 9px;color:var(--muted);font-size:13px;border-bottom:2px solid transparent}.tab:first-child{color:var(--text);border-bottom-color:var(--primary)}.tab-panel{min-width:0}
.details{border:1px solid var(--border);border-radius:8px;background:var(--surface);padding:8px 10px}.details summary{cursor:default;font-weight:600}.details>div,.details>.stack{margin-top:8px}
.field{display:flex;flex-direction:column;gap:5px}.field-label{color:var(--muted);font-size:12px;font-weight:600}.input{min-height:34px;border:1px solid var(--border);border-radius:7px;background:var(--surface2);color:var(--muted);padding:7px 9px;font-size:13px}.input.multiline{min-height:74px}
.choices{display:flex;flex-wrap:wrap;gap:6px}.choice{display:flex;flex-direction:column;gap:2px;border:1px solid var(--border);border-radius:7px;background:var(--surface2);padding:6px 9px;font-size:13px}.choice-desc{color:var(--muted);font-size:11px}
.slider{display:flex;align-items:center;gap:10px}.slider-track{position:relative;flex:1;height:6px;border-radius:999px;background:var(--surface2)}.slider-fill{height:100%;border-radius:999px;background:var(--primary)}.slider-thumb{position:absolute;top:50%;width:14px;height:14px;border-radius:50%;background:var(--text);border:2px solid var(--primary);transform:translate(-50%,-50%)}.slider-value{color:var(--muted);font-size:12px;min-width:44px;text-align:right}
.button{display:inline-flex;align-items:center;justify-content:center;height:32px;padding:0 12px;border:1px solid var(--border);border-radius:7px;background:var(--surface2);color:var(--text);font-size:13px;font-weight:600;white-space:nowrap}.button.primary{background:var(--primary);border-color:var(--primary);color:#0f1420}
.unknown{border:1px dashed var(--border);border-radius:7px;padding:8px 10px;color:var(--muted);font-size:13px}
`;

const renderOpenUiNode = (node, { theme = 'dark' } = {}) => (`<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><style>${css(theme)}</style></head><body><div id="openui">${renderNode(node)}</div></body></html>`);

const renderOpenUiProgram = (program, options = {}) => renderOpenUiNode(parseProgram(program).root, options);

module.exports = {
  renderOpenUiNode,
  renderOpenUiProgram,
  renderNode,
};
