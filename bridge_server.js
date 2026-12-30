#!/usr/bin/env node
/*
 * bridge_server.js — 危险品台账回填本地服务（给「危险品台账回填.html」提供接口）
 *   1. 托管网页 HTML；
 *   2. 代理货站接口（避免浏览器跨域）；
 *   3. 调用金山文档连接器写行（mcporter + kdocs-workbuddy），并维护 ledger_known.json 去重快照。
 *
 * 用法：node bridge_server.js [--no-open] [--port 8765]
 */
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const core = require('./dg_core.js');

const DIR = __dirname;
const CFG_PATH = path.join(DIR, 'config.json');
const KNOWN_PATH = path.join(DIR, 'ledger_known.json');
const HTML_PATH = path.join(DIR, '危险品台账回填.html');

const argv = process.argv.slice(2);
const NO_OPEN = argv.indexOf('--no-open') >= 0;
let PORT = 8765;
const pi = argv.indexOf('--port');
if (pi >= 0 && argv[pi + 1]) PORT = Number(argv[pi + 1]) || 8765;

function loadConfig() {
  const cfg = JSON.parse(fs.readFileSync(CFG_PATH, 'utf8'));
  if (!cfg.kdocs) cfg.kdocs = {};
  return cfg;
}

function loadKnown() {
  if (!fs.existsSync(KNOWN_PATH)) return { rows: [] };
  try {
    const j = JSON.parse(fs.readFileSync(KNOWN_PATH, 'utf8'));
    if (!Array.isArray(j.rows)) j.rows = [];
    return j;
  } catch (e) { return { rows: [] }; }
}

function saveKnown(known) {
  known.updatedAt = new Date().toISOString();
  fs.writeFileSync(KNOWN_PATH, JSON.stringify(known, null, 1), 'utf8');
}

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS'
  });
  res.end(body);
}

function readBody(req) {
  return new Promise(function (resolve, reject) {
    let raw = '';
    req.on('data', function (c) {
      raw += c;
      if (raw.length > 5 * 1024 * 1024) { reject(new Error('请求体过大')); req.destroy(); }
    });
    req.on('end', function () {
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (e) { reject(new Error('请求体不是合法 JSON')); }
    });
    req.on('error', reject);
  });
}

async function handleScan(body) {
  const cfg = loadConfig();
  if (!cfg.cargoBase || !cfg.cargoToken) throw new Error('缺少货站配置（接口地址 / token），请先填写并保存');
  const from = String(body.from || '').trim();
  const to = String(body.to || from).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) throw new Error('请填写正确的日期（YYYY-MM-DD）');
  if (from > to) throw new Error('开始日期不能晚于结束日期');
  const known = loadKnown();
  const tuneCfg = {
    cargoBase: String(body.cargoBase || cfg.cargoBase || '').trim() || cfg.cargoBase,
    cargoToken: String(body.cargoToken || cfg.cargoToken || '').trim(),
    userCode: String(body.userCode || cfg.userCode || '').trim()
  };
  const result = await core.scanRange(tuneCfg, { from: from, to: to, flight: body.flight || '', known: known });
  result.knownCount = (known.rows || []).length;
  result.auth = core.mcporterReady();
  result.kdocs = {
    fileId: (cfg.kdocs || {}).fileId || '',
    fileName: (cfg.kdocs || {}).fileName || '危险品收运台账.xlsx',
    worksheetId: (cfg.kdocs || {}).worksheetId || 1,
    sheetName: (cfg.kdocs || {}).sheetName || 'Sheet1'
  };
  return result;
}

async function handlePush(body) {
  const cfg = loadConfig();
  const kc = cfg.kdocs || {};
  if (!kc.fileId || !kc.worksheetId) throw new Error('config.json 缺少 kdocs.fileId / worksheetId');
  const auth = core.mcporterReady();
  if (!auth.ok) throw new Error(auth.msg);
  const list = Array.isArray(body.items) ? body.items : [];
  if (!list.length) throw new Error('没有待写入的行');
  const known = loadKnown();
  const has = function (wb) { return (known.rows || []).some(function (r) { return r && String(r.wb) === String(wb); }); };
  const results = [];
  for (let i = 0; i < list.length; i++) {
    const it = list[i];
    if (!it || !it.wb || !Array.isArray(it.row)) { results.push({ wb: (it && it.wb) || '', ok: false, msg: '数据不完整' }); continue; }
    if (has(it.wb)) { results.push({ wb: it.wb, waybill: it.waybill || '', ok: true, skipped: true, msg: '台账快照已有，跳过' }); continue; }
    const r = core.insertRowSorted(kc, it.row);
    if (r.ok) {
      known.rows.push({ wb: it.wb, waybill: it.waybill || '', date: it.row[0] || '', flight: it.row[1] || '' });
      saveKnown(known);
      results.push({ wb: it.wb, waybill: it.waybill || '', ok: true, msg: r.msg || '已写入' });
    } else {
      results.push({ wb: it.wb, waybill: it.waybill || '', ok: false, msg: String(r.msg || '写入失败').slice(0, 300) });
    }
    if (i < list.length - 1) await core.sleep(600);
  }
  return { ok: true, results: results, knownCount: (known.rows || []).length, fileName: kc.fileName || '' };
}

/* 与金山文档对比：实时读取线上台账，对照本地快照（只读，不改表格） */
function buildCompareResult(kc, led) {
  const known = loadKnown();
  const snapSet = {};
  (known.rows || []).forEach(function (r) { if (r && r.wb) snapSet[String(r.wb)] = r; });
  const onlyOnline = [];
  const seenOnline = {};
  led.entries.forEach(function (e) {
    if (seenOnline[e.wb] || snapSet[e.wb]) return;
    seenOnline[e.wb] = 1;
    onlyOnline.push({ wb: e.wb, waybill: e.waybill, date: e.date, flight: e.flight, excelRow: e.excelRow, goods: e.goods, remark: e.remark });
  });
  const onlySnapshot = [];
  (known.rows || []).forEach(function (r) {
    if (!r || !r.wb) return;
    const wb = String(r.wb);
    if (!led.byWb[wb]) onlySnapshot.push({ wb: wb, waybill: r.waybill || '', date: r.date || '', flight: r.flight || '' });
  });
  const uniqueCount = Object.keys(led.byWb).length;
  return {
    ok: true,
    checkedAt: new Date().toISOString(),
    sheetName: led.sheetName,
    sheetId: led.sheetId,
    rowCount: led.entries.length,
    uniqueCount: uniqueCount,
    onlineWbs: Object.keys(led.byWb),
    duplicates: led.duplicates,
    onlyOnline: onlyOnline,
    onlySnapshot: onlySnapshot,
    snapshotCount: (known.rows || []).length,
    snapshotUpdatedAt: known.updatedAt || '',
    lastRows: led.entries.slice(-5).reverse()
  };
}

async function handleCompare() {
  const cfg = loadConfig();
  const kc = cfg.kdocs || {};
  if (!kc.fileId) throw new Error('config.json 缺少 kdocs.fileId');
  const auth = core.mcporterReady();
  if (!auth.ok) throw new Error(auth.msg);
  const led = core.readLedger(kc);
  return buildCompareResult(kc, led);
}

/* 用线上台账重建本地去重快照 ledger_known.json */
async function handleSyncKnown() {
  const cfg = loadConfig();
  const kc = cfg.kdocs || {};
  if (!kc.fileId) throw new Error('config.json 缺少 kdocs.fileId');
  const auth = core.mcporterReady();
  if (!auth.ok) throw new Error(auth.msg);
  const led = core.readLedger(kc);
  const rows = [];
  const seen = {};
  led.entries.forEach(function (e) {
    if (seen[e.wb]) return;
    seen[e.wb] = 1;
    rows.push({ wb: e.wb, waybill: e.waybill, date: e.date, flight: e.flight });
  });
  const known = { fileId: kc.fileId || '', sheet: kc.sheetName || 'Sheet1', rows: rows };
  saveKnown(known);
  return { ok: true, knownCount: rows.length, updatedAt: known.updatedAt };
}

function handleState() {
  const cfg = loadConfig();
  const known = loadKnown();
  const auth = core.mcporterReady();
  return {
    ok: true,
    cargoBase: cfg.cargoBase || '',
    hasCargoToken: !!(cfg.cargoToken || ''),
    userCode: cfg.userCode || '',
    kdocs: {
      fileId: (cfg.kdocs || {}).fileId || '',
      fileName: (cfg.kdocs || {}).fileName || '',
      worksheetId: (cfg.kdocs || {}).worksheetId || 1,
      sheetName: (cfg.kdocs || {}).sheetName || 'Sheet1'
    },
    knownCount: (known.rows || []).length,
    knownUpdatedAt: known.updatedAt || '',
    auth: auth,
    columns: core.COLUMNS,
    outDir: path.join(DIR, 'out')
  };
}

function handleConfig(body) {
  const cfg = loadConfig();
  if (body.cargoBase !== undefined) cfg.cargoBase = String(body.cargoBase || '').trim();
  if (body.cargoToken !== undefined) cfg.cargoToken = String(body.cargoToken || '').trim();
  if (body.userCode !== undefined) cfg.userCode = String(body.userCode || '').trim();
  fs.writeFileSync(CFG_PATH, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
  return { ok: true };
}

/* ---------- 带进度的流式接口（NDJSON：逐行推送进度和最终结果） ---------- */
function ndjsonStart(res) {
  res.writeHead(200, {
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'X-Accel-Buffering': 'no'
  });
}
function ndjsonSend(res, obj) {
  try { res.write(JSON.stringify(obj) + '\n'); } catch (e) {}
}

async function handleScanStream(body, res) {
  ndjsonStart(res);
  try {
    const cfg = loadConfig();
    if (!cfg.cargoBase || !cfg.cargoToken) throw new Error('缺少货站配置（接口地址 / token），请先填写并保存');
    const from = String(body.from || '').trim();
    const to = String(body.to || from).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) throw new Error('请填写正确的日期（YYYY-MM-DD）');
    if (from > to) throw new Error('开始日期不能晚于结束日期');
    const known = loadKnown();
    const tuneCfg = {
      cargoBase: String(body.cargoBase || cfg.cargoBase || '').trim() || cfg.cargoBase,
      cargoToken: String(body.cargoToken || cfg.cargoToken || '').trim(),
      userCode: String(body.userCode || cfg.userCode || '').trim()
    };
    const result = await core.scanRange(tuneCfg, {
      from: from, to: to, flight: body.flight || '', known: known,
      onEvent: function (ev) { ndjsonSend(res, Object.assign({ type: 'progress' }, ev)); }
    });
    result.knownCount = (known.rows || []).length;
    result.auth = core.mcporterReady();
    result.kdocs = {
      fileId: (cfg.kdocs || {}).fileId || '',
      fileName: (cfg.kdocs || {}).fileName || '危险品收运台账.xlsx',
      worksheetId: (cfg.kdocs || {}).worksheetId || 1,
      sheetName: (cfg.kdocs || {}).sheetName || 'Sheet1'
    };
    ndjsonSend(res, { type: 'result', result: result });
  } catch (e) {
    ndjsonSend(res, { type: 'error', error: e && e.message ? e.message : String(e) });
  }
  try { res.end(); } catch (e) {}
}

async function handleCompareStream(body, res) {
  ndjsonStart(res);
  try {
    const cfg = loadConfig();
    const kc = cfg.kdocs || {};
    if (!kc.fileId) throw new Error('config.json 缺少 kdocs.fileId');
    const auth = core.mcporterReady();
    if (!auth.ok) throw new Error(auth.msg);
    ndjsonSend(res, { type: 'progress', pct: 10, text: '读取金山文档工作表信息…' });
    const sh = await core.kdocsSheetInfoAsync(kc);
    ndjsonSend(res, { type: 'progress', pct: 25, text: '正在读取《' + ((kc.fileName) || '台账') + '》' + (sh.sheetName || '') + ' 全部数据（约 ' + (Number(sh.rowTo || 0) + 1) + ' 行）…' });
    const led = await core.readLedgerAsync(kc, sh);
    ndjsonSend(res, { type: 'progress', pct: 85, text: '读取完成（' + led.entries.length + ' 条记录），正在对比差异…' });
    const out = buildCompareResult(kc, led);
    ndjsonSend(res, { type: 'progress', pct: 100, text: '对比完成' });
    ndjsonSend(res, { type: 'result', result: out });
  } catch (e) {
    ndjsonSend(res, { type: 'error', error: e && e.message ? e.message : String(e) });
  }
  try { res.end(); } catch (e) {}
}

const server = http.createServer(async function (req, res) {
  try {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'OPTIONS') { json(res, 204, {}); return; }
    if (req.method === 'GET' && (u.pathname === '/' || u.pathname === '/index.html')) {
      const html = fs.readFileSync(HTML_PATH, 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
      return;
    }
    if (req.method === 'GET' && u.pathname === '/api/state') { json(res, 200, handleState()); return; }
    if (req.method === 'POST' && u.pathname === '/api/config') { const b = await readBody(req); json(res, 200, handleConfig(b)); return; }
    if (req.method === 'POST' && u.pathname === '/api/scan') { const b = await readBody(req); json(res, 200, await handleScan(b)); return; }
    if (req.method === 'POST' && u.pathname === '/api/scan-stream') { const b = await readBody(req); await handleScanStream(b, res); return; }
    if (req.method === 'POST' && u.pathname === '/api/push') { const b = await readBody(req); json(res, 200, await handlePush(b)); return; }
    if (u.pathname === '/api/compare') { json(res, 200, await handleCompare()); return; }
    if (req.method === 'POST' && u.pathname === '/api/compare-stream') { const b = await readBody(req); await handleCompareStream(b, res); return; }
    if (req.method === 'POST' && u.pathname === '/api/sync-known') { json(res, 200, await handleSyncKnown()); return; }
    if (u.pathname === '/favicon.ico') { res.writeHead(204); res.end(); return; }
    json(res, 404, { ok: false, error: '接口不存在' });
  } catch (e) {
    json(res, 200, { ok: false, error: e && e.message ? e.message : String(e) });
  }
});

function openBrowser(url) {
  if (NO_OPEN) return;
  try {
    if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    else if (process.platform === 'darwin') spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    else spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
  } catch (e) {}
}

function listen(port, attempt) {
  server.once('error', function (err) {
    if (err && err.code === 'EADDRINUSE' && attempt < 10) {
      listen(port + 1, attempt + 1);
    } else {
      console.error('启动失败：' + (err && err.message ? err.message : err));
      process.exit(1);
    }
  });
  server.listen(port, '127.0.0.1', function () {
    const url = 'http://127.0.0.1:' + port + '/';
    console.log('');
    console.log('  危险品台账回填 本地服务已启动');
    console.log('  ' + url);
    console.log('  关闭本窗口即停止服务。');
    console.log('');
    openBrowser(url);
  });
}

if (!fs.existsSync(HTML_PATH)) {
  console.error('找不到网页文件：' + HTML_PATH);
  process.exit(1);
}
listen(PORT, 0);
