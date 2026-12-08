// ============================================================================
// 设置接口的集成测试（重点：语音转写）。
//  · 保存 asr 能被路由识别（以前只认 embedding / vision，asr 会被当成 embedding 保存而报错）
//  · 勾了「沿用连接」时不需要自己的地址，也能保存成功
//  · 保存后 /state 的 capabilities.asr.enabled 立刻变成 true（客户端缓存要刷新）
//  · /asr-test 在沿用模式下用向量的地址探活
// 运行：ELECTRON_RUN_AS_NODE=1 "<NODE>" test/settings-asr.mjs
// ============================================================================
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { openStore } from '../lib/store.mjs';
import { createEmbedder, createIndex } from '../lib/index.mjs';
import { createSettingsStore } from '../lib/settings.mjs';
import { createAsrClient } from '../lib/asr.mjs';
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
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-kb-setasr-'));
const store = openStore({ root, logger });
const settings = createSettingsStore({ root, logger });
const embedder = createEmbedder({ resolve: () => settings.embedding(), logger });
const index = createIndex({ store, embedder });
const media = { available: () => false, describe: () => ({ available: false }) };
const asr = createAsrClient({ resolve: () => settings.asrEffective(), logger, media });

// 假服务：既当 embedding（/embeddings）也当 ASR（/audio/transcriptions、/chat/completions）
const hits = [];
const fake = http.createServer((req, res) => {
	let size = 0;
	req.on('data', (chunk) => { size += chunk.length; });
	req.on('end', () => {
		hits.push(req.url);
		res.writeHead(200, { 'content-type': 'application/json' });
		if (req.url.endsWith('/embeddings')) {
			res.end(JSON.stringify({ data: [{ embedding: new Array(8).fill(0.1) }] }));
			return;
		}
		if (req.url.endsWith('/chat/completions')) {
			res.end(JSON.stringify({ choices: [{ message: { content: [{ text: '测试' }] } }] }));
			return;
		}
		res.end(JSON.stringify({ text: '测试' }));
	});
});
await new Promise((resolve) => fake.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${fake.address().port}/v1`;

let origin = '';
const webServer = { getOrigin: () => origin, register: () => {} };
const config = { maxFileBytes: 1 << 20 };
const noop = () => {};
const { routes } = createRoutes({
	store, index, pipeline: { enqueue: noop, pendingInfo: () => ({ queued: 0, active: 0, concurrency: 1 }) },
	embedder, vision: null, settings, config, logger, webServer, token: 'tk',
	previewer: { supports: () => false, available: () => false }, exam: {}, media,
	chunked: { init: noop, put: noop, complete: noop, abort: noop, purgeStale: noop, chunkSize: 0 },
	asr,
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

console.log('\n[1] 先把「连接」存好（向量那一套）');
{
	const res = await request('POST', '/settings', {
		embedding: { enabled: true, baseUrl: base, model: 'text-embedding-v4', apiKey: 'shared-key' },
	});
	check('保存向量设置成功', res.status === 200, `${res.status} ${res.body.slice(0, 120)}`);
}

console.log('\n[2] 保存语音转写（沿用连接、不填地址）');
{
	const res = await request('POST', '/settings', {
		asr: { provider: 'qwen', useShared: true, enabled: true, model: 'qwen3-asr-flash' },
	});
	check('asr 能保存（以前会被当成 embedding 报错）', res.status === 200, `${res.status} ${res.body.slice(0, 200)}`);
	const parsed = JSON.parse(res.body);
	check('返回体里有 asr', Boolean(parsed.asr), JSON.stringify(parsed).slice(0, 160));
	check('asr.enabled 已保存', parsed.asr?.enabled === true, String(parsed.asr?.enabled));
	check('asr.useShared 已保存', parsed.asr?.useShared === true, String(parsed.asr?.useShared));
	check('asr.provider 已保存', parsed.asr?.provider === 'qwen', String(parsed.asr?.provider));
}

console.log('\n[3] 保存后能力立刻生效（不重启）');
{
	const state = await request('GET', '/state');
	const caps = JSON.parse(state.body).capabilities;
	check('capabilities.asr 存在', Boolean(caps.asr), JSON.stringify(caps).slice(0, 120));
	check('capabilities.asr.enabled 已是 true', caps.asr?.enabled === true, JSON.stringify(caps.asr));
	check('capabilities.asr.usable 已是 true', caps.asr?.usable === true, JSON.stringify(caps.asr));
	check('provider 透传', caps.asr?.provider === 'qwen', String(caps.asr?.provider));
}

console.log('\n[4] 沿用模式下测试连接（地址取自「连接」）');
{
	const res = await request('POST', '/asr-test', { provider: 'qwen', baseUrl: '', model: 'qwen3-asr-flash', apiKey: '' });
	check('测试请求成功', res.status === 200, `${res.status} ${res.body.slice(0, 120)}`);
	const probe = JSON.parse(res.body).probe;
	check('测试通过', probe?.ok === true, JSON.stringify(probe));
	check('真的打到了服务（chat/completions）', hits.some((url) => url.endsWith('/chat/completions')), hits.join(','));
}

console.log('\n[5] 关掉沿用并用自己的地址');
{
	const res = await request('POST', '/settings', {
		asr: { provider: 'openai', useShared: false, enabled: true, baseUrl: base, model: 'whisper-1', apiKey: 'own-key' },
	});
	check('不沿用也能保存', res.status === 200, `${res.status} ${res.body.slice(0, 160)}`);
	const effective = settings.asrEffective();
	check('地址用自己的', effective.baseUrl === base, effective.baseUrl);
	check('Key 用自己的', effective.apiKey === 'own-key', effective.apiKey);
}

server.close();
fake.close();
store.close();
fs.rmSync(root, { recursive: true, force: true });

if (failures.length) {
	console.log(`\n失败 ${failures.length} 项：`);
	for (const item of failures) console.log(` - ${item}`);
	process.exit(1);
}
console.log('\n全部通过 ✓');
