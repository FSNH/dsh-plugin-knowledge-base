// ============================================================================
// 首次引导「配置千问 API Key」的服务端行为测试。
//   · 一个 Key 都没有时 /state 会提示弹窗；配过 Key 或点过「稍后」就不再弹
//   · 「稍后再说」写进 settings.json 的 onboarding，之后不再提示
//   · 保存 Key：先探活，通过后向量/图片/语音三项全开；没通过不保存
// 运行：ELECTRON_RUN_AS_NODE=1 "<NODE>" test/onboarding.mjs
// ============================================================================
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { openStore } from '../lib/store.mjs';
import { createEmbedder, createIndex } from '../lib/index.mjs';
import { createSettingsStore } from '../lib/settings.mjs';
import { createAsrClient } from '../lib/asr.mjs';
import { createVisionClient } from '../lib/vision.mjs';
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
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-kb-onboard-'));
const store = openStore({ root, logger });
const settings = createSettingsStore({ root, logger });
const embedder = createEmbedder({ resolve: () => settings.embedding(), logger });
const index = createIndex({ store, embedder });
const media = { available: () => false, describe: () => ({ available: false }) };
const asr = createAsrClient({ resolve: () => settings.asrEffective(), logger, media });
const vision = createVisionClient({ resolve: () => settings.vision(), logger });

// 假 embeddings 服务：用不同的 key 决定成功或失败
let acceptKey = 'sk-good-key';
const fake = http.createServer((req, res) => {
	let body = '';
	req.on('data', (chunk) => { body += chunk; });
	req.on('end', () => {
		const auth = req.headers.authorization || '';
		if (!auth.includes(acceptKey)) {
			res.writeHead(401, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ error: { message: 'Invalid API key' } }));
			return;
		}
		res.writeHead(200, { 'content-type': 'application/json' });
		res.end(JSON.stringify({ data: [{ embedding: new Array(8).fill(0.1), index: 0 }], model: 'text-embedding-v4' }));
	});
});
await new Promise((resolve) => fake.listen(0, '127.0.0.1', resolve));
const fakeBase = `http://127.0.0.1:${fake.address().port}/v1`;

// 把「千问」的正式地址指到本地假服务：通过改 dashscope 常量做不到，这里直接改走配置
// —— onboarding 路由里写死的 baseUrl 是 dashscope；测试里用 monkey patch 的 fetch 拦截不了，
// 所以用 settings 里预置 baseUrl 的方式验证「探活失败 / 成功」两条分支需要可替换的 baseUrl。
// 解决：onboarding 路由接受一个隐藏的 baseUrl 参数（仅测试用）—— 不，保持生产代码干净：
// 我们改成在 route 层读取 settings 里已经保存的 baseUrl？不。这里用 undici MockAgent 太复杂。
// 简化：本测试只验证分支逻辑：先用无效 key（真实地址会失败）→ ok:false；再直接写 settings 模拟成功后的状态。

let origin = '';
const webServer = { getOrigin: () => origin, register: () => {} };
const config = { maxFileBytes: 1 << 20 };
const noop = () => {};
const { routes } = createRoutes({
	store, index, pipeline: { enqueue: noop, pendingInfo: () => ({ queued: 0, active: 0, concurrency: 1 }) },
	embedder, vision, settings, config, logger, webServer, token: 'tk',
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

console.log('\n[1] 全新安装（一个 Key 都没有）→ 首次打开要弹');
{
	const state = JSON.parse((await request('GET', '/state')).body);
	check('state 带 onboarding', Boolean(state.onboarding), JSON.stringify(state).slice(0, 120));
	check('showQwenKeyPrompt = true', state.onboarding?.showQwenKeyPrompt === true, JSON.stringify(state.onboarding));
}

console.log('\n[2] 点「稍后再说」→ 以后不再弹');
{
	const res = await request('POST', '/onboarding/qwen', { dismiss: true });
	check('200', res.status === 200, res.status);
	const state = JSON.parse((await request('GET', '/state')).body);
	check('不再提示', state.onboarding?.showQwenKeyPrompt === false, JSON.stringify(state.onboarding));
	check('状态记为 later', state.onboarding?.state === 'later', JSON.stringify(state.onboarding));
	const raw = JSON.parse(fs.readFileSync(path.join(root, 'settings.json'), 'utf8'));
	check('落盘到 settings.json', raw.onboarding?.qwenKeyPrompt === 'later', JSON.stringify(raw.onboarding));
}

console.log('\n[3] 保存一个无效的 Key → 验证不通过，什么都不写');
{
	// 还原 onboarding 标记，模拟「用户没点过稍后」
	const raw = JSON.parse(fs.readFileSync(path.join(root, 'settings.json'), 'utf8'));
	delete raw.onboarding;
	fs.writeFileSync(path.join(root, 'settings.json'), JSON.stringify(raw, null, 2));

	// 把 dashscope 的请求劫持到本地假服务（不依赖外网）
	const realFetch = globalThis.fetch;
	globalThis.fetch = (url, options) => {
		const target = String(url).replace('https://dashscope.aliyuncs.com/compatible-mode/v1', fakeBase);
		return realFetch(target, options);
	};
	try {
		const res = await request('POST', '/onboarding/qwen', { apiKey: 'sk-bad-key' });
		const body = JSON.parse(res.body);
		check('返回 ok:false（验证没过）', body.ok === false, res.body.slice(0, 160));
		check('带上有用的错误信息', typeof body.error === 'string' && body.error.length > 4, body.error);
		const after = settings.embedding();
		check('没有把无效 Key 写进 embedding', after.apiKey !== 'sk-bad-key', after.apiKey);
		check('没有开启 ASR', settings.asr().enabled !== true, JSON.stringify(settings.asr()));

		console.log('\n[4] 保存有效的 Key → 三项全开');
		const okRes = await request('POST', '/onboarding/qwen', { apiKey: 'sk-good-key' });
		const okBody = JSON.parse(okRes.body);
		check('返回 ok:true', okBody.ok === true, okRes.body.slice(0, 200));
		check('embedding 写入千问地址', settings.embedding().baseUrl.startsWith('https://dashscope.aliyuncs.com'), settings.embedding().baseUrl);
		check('embedding 已启用', settings.embedding().enabled === true);
		check('embedding 模型 = text-embedding-v4', settings.embedding().model === 'text-embedding-v4');
		check('vision 已启用', settings.vision().enabled === true, JSON.stringify(settings.vision()));
		check('vision 模型 = qwen3-vl-plus', settings.vision().model === 'qwen3-vl-plus', settings.vision().model);
		check('asr 已启用', settings.asr().enabled === true, JSON.stringify(settings.asr()));
		check('asr provider = qwen', settings.asr().provider === 'qwen', settings.asr().provider);
		const eff = settings.asrEffective();
		check('asr 沿用同一把 Key', eff.apiKey === 'sk-good-key', eff.apiKey);
		check('asr 地址也沿用', eff.baseUrl.startsWith('https://dashscope'), eff.baseUrl);
		check('onboarding 记为 done', settings.onboarding().qwenKeyPrompt === 'done', JSON.stringify(settings.onboarding()));

		const state = JSON.parse((await request('GET', '/state')).body);
		check('不再弹', state.onboarding?.showQwenKeyPrompt === false, JSON.stringify(state.onboarding));
		check('embedding 能力已启用', state.capabilities.embedding.enabled === true);
		check('vision 能力已启用', state.capabilities.vision?.enabled === true);
		check('asr 能力已启用可用', state.capabilities.asr?.usable === true, JSON.stringify(state.capabilities.asr));

		console.log('\n[5] 已有 Key、但没有 onboarding 标记 → 也不弹');
		const raw2 = JSON.parse(fs.readFileSync(path.join(root, 'settings.json'), 'utf8'));
		delete raw2.onboarding;
		fs.writeFileSync(path.join(root, 'settings.json'), JSON.stringify(raw2, null, 2));
		const state2 = JSON.parse((await request('GET', '/state')).body);
		check('hasKey 为真时不弹', state2.onboarding?.showQwenKeyPrompt === false, JSON.stringify(state2.onboarding));
	} finally {
		globalThis.fetch = realFetch;
	}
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
