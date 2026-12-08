// ============================================================================
// 「等我确认」链路测试：工具登记任务 → 面板取任务 → 用户确认/取消 → 结果回传。
// 运行：ELECTRON_RUN_AS_NODE=1 "<NODE>" test/pending.mjs
// ============================================================================
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { openStore } from '../lib/store.mjs';
import { createEmbedder, createIndex } from '../lib/index.mjs';
import { createPipeline } from '../lib/pipeline.mjs';
import { createLocalUploader } from '../lib/uploader.mjs';
import { createPendingDecisions } from '../lib/pending.mjs';
import { createRoutes } from '../lib/routes.mjs';

const failures = [];
function check(name, condition, detail = '') {
	if (condition) {
		console.log(`  ok   ${name}`);
		return;
	}
	failures.push(`${name} ${detail}`);
	console.log(`  FAIL ${name} ${detail}`);
}

const logger = { info: () => {}, warn: () => {}, error: () => {} };
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-kb-pending-'));
const store = openStore({ root, logger });
const embedder = createEmbedder({ config: { enabled: false }, logger });
const index = createIndex({ store, embedder });
const pipeline = createPipeline({
	store, index, embedder, logger, config: { parseConcurrency: 1 },
	previewer: { supports: () => false, available: () => false }, vision: null,
});
const uploader = createLocalUploader({
	store, pipeline,
	previewer: { supports: () => false, available: () => false }, vision: null,
	config: { maxFileBytes: 1 << 20 }, logger,
});
const pending = createPendingDecisions({ logger });

// 起一个最小 http 服务跑路由
const webServer = { getOrigin: () => origin, register: () => {} };
let origin = '';
const { routes } = createRoutes({
	store, index, pipeline: { enqueue: () => {}, pendingInfo: () => ({ queued: 0, active: 0, concurrency: 1 }) },
	embedder, vision: null,
	settings: { hasSaved: () => false, publicEmbedding: () => ({}), publicVision: () => ({}), publicAsr: () => ({}), embedding: () => ({}), vision: () => ({}), asr: () => ({}), asrEffective: () => ({}), saveEmbedding: () => ({ ok: true }), saveVision: () => ({ ok: true }), saveAsr: () => ({ ok: true }) },
	config: { maxFileBytes: 1 << 20 }, logger, webServer, token: 'tk',
	previewer: { supports: () => false, available: () => false }, exam: {},
	media: { available: () => false, describe: () => ({ available: false }) },
	chunked: { init: () => {}, put: () => {}, complete: () => {}, abort: () => {}, purgeStale: () => {}, chunkSize: 0 },
	asr: { describe: () => ({ enabled: false, usable: false }), refresh: () => {}, transcribe: async () => ({ cues: [] }) },
	uploader, pending,
});
const server = http.createServer((req, res) => {
	const url = new URL(req.url, 'http://local');
	const route = routes.find((item) => item.path === url.pathname);
	if (!route) return res.writeHead(404).end('no route');
	return Promise.resolve(route.handler(req, res));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
origin = `http://127.0.0.1:${server.address().port}`;

function request(method, p, body) {
	return new Promise((resolve, reject) => {
		const req = http.request(`${origin}/api/kb/v1${p}`, {
			method,
			headers: { 'x-kb-client': '1', ...(body ? { 'content-type': 'application/json' } : {}) },
		}, (res) => {
			const chunks = [];
			res.on('data', (chunk) => chunks.push(chunk));
			res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
		});
		req.on('error', reject);
		if (body) req.write(JSON.stringify(body));
		req.end();
	});
}

// ── 1. pending 单元行为 ─────────────────────────────────────
console.log('\n[1] pending 基础行为');
{
	const { id } = pending.create({ needsDecision: 'pickLibrary', summary: '选一个库', args: { content: 'x', name: 'a.md' }, libraries: [{ id: 'k1', name: '库一', docs: 2 }] });
	check('create 返回 id', Boolean(id), id);
	check('list 里有它', pending.list().some((item) => item.id === id));
	const pub = pending.list().find((item) => item.id === id);
	check('公开结构不含文件内容', pub && !('content' in pub) && pub.hasContent === true, JSON.stringify(pub).slice(0, 120));
	check('带上候选库', (pub.libraries || []).length === 1);

	const waiting = pending.wait(id, 5_000);
	pending.settle(id, { ok: true, summary: '已存入' });
	const result = await waiting;
	check('等待方拿到结果', result?.ok === true && result.summary === '已存入', JSON.stringify(result));
	check('结算后从列表消失', !pending.list().some((item) => item.id === id));

	const { id: id2 } = pending.create({ needsDecision: 'createLibrary', summary: '没库' });
	const timed = await pending.wait(id2, 120);
	check('超时返回 timeout', timed?.timeout === true, JSON.stringify(timed));
}

function drainPending() {
	for (const leftover of pending.list()) pending.settle(leftover.id, { ok: false, cancelled: true });
}

// ── 1.5 轮询诊断 ──────────────────────────────────────────
console.log('\n[1.5] 面板轮询诊断');
{
	const before = pending.stats().pollCount;
	await request('GET', '/pending');
	const after = pending.stats();
	check('拉一次 /pending 计数 +1', after.pollCount > before, `${before} → ${after.pollCount}`);
	check('记录了最近一次时间', after.lastPollAt > 0, String(after.lastPollAt));
}

// ── 2. GET /pending ────────────────────────────────────────
console.log('\n[2] 面板取任务');
{
	drainPending();
	const kb = store.createKb({ id: 'k_pd0001', name: '待确认库', now: Date.now() });
	pending.create({ needsDecision: 'pickLibrary', summary: '放进哪个库？', args: { content: '# 内容', name: '记录.md' }, libraries: [{ id: kb.id, name: kb.name, docs: 0 }] });
	const res = await request('GET', '/pending');
	check('200', res.status === 200, res.status);
	const items = JSON.parse(res.body).items;
	check('返回一个任务', items.length === 1, String(items.length));
	check('带文件信息', items[0].contentName === '记录.md', items[0].contentName);
}

// ── 3. 确认入库 ────────────────────────────────────────────
console.log('\n[3] 确认后真的入库');
{
	const items = JSON.parse((await request('GET', '/pending')).body).items;
	const target = items[0];
	const res = await request('POST', '/pending/confirm', {
		pendingId: target.id, kbId: 'k_pd0001', folder: '确认', onConflict: 'rename',
	});
	const result = JSON.parse(res.body);
	check('返回 ok', result.ok === true, JSON.stringify(result).slice(0, 160));
	check('文件入库了', (result.uploaded || []).length === 1, JSON.stringify(result.uploaded));
	check('落在指定文件夹', /确认 \/ 记录\.md$/.test(result.uploaded?.[0]?.path || ''), result.uploaded?.[0]?.path);
	check('任务已结束', JSON.parse((await request('GET', '/pending')).body).items.length === 0);
	check('节点确实在库里', store.listNodes('k_pd0001').some((node) => node.name === '记录.md'));
}

// ── 4. 取消不入库 ──────────────────────────────────────────
console.log('\n[4] 取消');
	drainPending();
{
	pending.create({ needsDecision: 'pickLibrary', summary: 'x', args: { content: 'y', name: '不要.md' } });
	const item = JSON.parse((await request('GET', '/pending')).body).items[0];
	const res = await request('POST', '/pending/cancel', { pendingId: item.id });
	check('取消成功', res.status === 200, res.status);
	check('没有写入文件', !store.listNodes('k_pd0001').some((node) => node.name === '不要.md'));
	check('列表清空', JSON.parse((await request('GET', '/pending')).body).items.length === 0);
}

// ── 5. 新建库确认 ──────────────────────────────────────────
console.log('\n[5] 弹窗里新建库');
	drainPending();
{
	pending.create({ needsDecision: 'createLibrary', summary: '要建库吗', args: { content: '# 新内容', name: '新库文档.md' } });
	const item = JSON.parse((await request('GET', '/pending')).body).items[0];
	const res = await request('POST', '/pending/confirm', {
		pendingId: item.id, kbName: '弹窗新建的库', createKb: true,
	});
	const result = JSON.parse(res.body);
	check('建库并入库', result.ok === true && result.created === true, JSON.stringify(result).slice(0, 160));
	check('新库出现在列表', store.listKbs().some((kb) => kb.name === '弹窗新建的库'));
}

// ── 6. 过期/无效 id ────────────────────────────────────────
console.log('\n[6] 无效任务');
{
	const res = await request('POST', '/pending/confirm', { pendingId: 'p_nope', kbId: 'k_pd0001' });
	check('404', res.status === 404, res.status);
	const cancel = await request('POST', '/pending/cancel', { pendingId: 'p_nope' });
	check('取消也 404', cancel.status === 404, cancel.status);
}

server.close();
store.close();
fs.rmSync(root, { recursive: true, force: true });

if (failures.length) {
	console.log(`\n失败 ${failures.length} 项：`);
	for (const item of failures) console.log(` - ${item}`);
	process.exit(1);
}
console.log('\n全部通过 ✓');
