// ============================================================================
// 分片上传的多片合并测试：生成一个 > 8 MiB 的真视频，切成多片走一遍，
// 验证合并后大小、可播放、解析完成。
// 运行：ELECTRON_RUN_AS_NODE=1 "<NODE>" test/upload-chunk.mjs
// ============================================================================
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { openStore } from '../lib/store.mjs';
import { createEmbedder, createIndex } from '../lib/index.mjs';
import { createPipeline } from '../lib/pipeline.mjs';
import { createMediaToolkit } from '../lib/media.mjs';
import { createChunkedUpload } from '../lib/upload.mjs';
import { createRoutes } from '../lib/routes.mjs';
import { createPreviewer } from '../lib/preview.mjs';
import { createExam } from '../lib/exam/engine.mjs';

const failures = [];
function check(name, condition, detail = '') {
	if (condition) {
		console.log(`  ok   ${name}`);
		return;
	}
	failures.push(`${name} ${detail}`);
	console.log(`  FAIL ${name} ${detail}`);
}

const logger = { info: () => {}, warn: (m) => console.log(`  warn: ${m}`), error: (m) => console.log(`  error: ${m}`) };
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-kb-chunk-'));
const store = openStore({ root, logger });
const embedder = createEmbedder({ config: { enabled: false }, logger });
const index = createIndex({ store, embedder });
const media = createMediaToolkit({ config: {}, logger });
const config = { parseConcurrency: 1, maxVideoBytes: 512 * 1024 * 1024 };
const previewer = createPreviewer({ store, getOfficeKit: () => undefined, logger });
const pipeline = createPipeline({ store, index, embedder, logger, config, previewer, media });
const exam = createExam({ store, logger });
const chunked = createChunkedUpload({ store, config, logger });

if (!media.available()) {
	console.log('  跳过：需要 ffmpeg');
	store.close();
	fs.rmSync(root, { recursive: true, force: true });
	process.exit(0);
}

let origin = '';
const webServer = { getOrigin: () => origin, register: () => {} };
const { routes } = createRoutes({
	store, index, pipeline, embedder, vision: null, settings: null, config, logger,
	webServer, token: 'tk', previewer, exam, media, chunked,
});
const server = http.createServer((req, res) => {
	const url = new URL(req.url, 'http://local');
	const route = routes.find((item) => item.path === url.pathname);
	if (!route) return res.writeHead(404).end('no route');
	return Promise.resolve(route.handler(req, res));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
origin = `http://127.0.0.1:${server.address().port}`;
const api = (p) => `${origin}/api/kb/v1${p}`;

function request(method, url, { body = null, extra = {} } = {}) {
	return new Promise((resolve, reject) => {
		const req = http.request(url, { method, headers: { 'x-kb-client': '1', ...extra } }, (res) => {
			const chunks = [];
			res.on('data', (chunk) => chunks.push(chunk));
			res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
		});
		req.on('error', reject);
		if (body) req.write(body);
		req.end();
	});
}

// 生成一个 >8MiB 的视频（保证至少两片）
const sample = path.join(root, 'big.mp4');
console.log('  生成测试视频…');
// 用随机噪声生成：testsrc 那种画面压缩率太高，压不出 8 MB 一片的文件
execFileSync(media.describe().ffmpeg, ['-y', '-f', 'lavfi',
	'-i', 'nullsrc=size=1280x720:rate=25:duration=3,geq=random(1)*255:128:128',
	'-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '24M', '-pix_fmt', 'yuv420p', sample],
	{ stdio: 'pipe', timeout: 180_000 });
const bytes = fs.readFileSync(sample);
const mb = (bytes.length / 1048576).toFixed(1);
console.log(`  样本 ${mb} MB`);
check('样本超过一片', bytes.length > 8 * 1024 * 1024, `${mb} MB`);

const kbId = JSON.parse((await request('POST', api('/node'), {
	body: JSON.stringify({ action: 'create-kb', name: '大文件测试' }),
	extra: { 'content-type': 'application/json' },
})).body.toString()).kbId;

const init = JSON.parse((await request('POST', api('/upload/init'), {
	body: JSON.stringify({ kbId, parentId: null, name: '大文件.mp4', size: bytes.length }),
	extra: { 'content-type': 'application/json' },
})).body.toString());
check('分片数 > 1', init.parts > 1, `parts=${init.parts}`);
check('初始没有已收分片', (init.received || []).length === 0);

const chunkSize = init.chunkSize;
let sent = 0;
for (let i = 0; i < init.parts; i += 1) {
	const start = i * chunkSize;
	const slice = bytes.subarray(start, Math.min(bytes.length, start + chunkSize));
	// eslint-disable-next-line no-await-in-loop
	const res = await request('POST', api(`/upload/chunk?uploadId=${init.uploadId}&index=${i}`), {
		body: slice,
		extra: { 'content-type': 'application/octet-stream' },
	});
	check(`分片 ${i} 写入`, res.status === 200, `status=${res.status}`);
	sent += 1;
	// 模拟断点：第 1 片传完后重新 init 应该看到已收分片
	if (i === 0) {
		// eslint-disable-next-line no-await-in-loop
		const again = JSON.parse((await request('POST', api('/upload/init'), {
			body: JSON.stringify({ kbId, parentId: null, name: '大文件.mp4', size: bytes.length }),
			extra: { 'content-type': 'application/json' },
		})).body.toString());
		check('新会话是独立的（不会串片）', (again.received || []).length === 0, JSON.stringify(again.received));
	}
}
check('分片全部上传', sent === init.parts, `${sent}/${init.parts}`);

const done = JSON.parse((await request('POST', api('/upload/complete'), {
	body: JSON.stringify({ uploadId: init.uploadId }),
	extra: { 'content-type': 'application/json' },
})).body.toString());
check('complete 返回节点', Boolean(done.node?.id), JSON.stringify(done).slice(0, 140));
check('合并后字节数一致', done.node?.bytes === bytes.length, `${done.node?.bytes}/${bytes.length}`);

let node = null;
for (let i = 0; i < 60; i += 1) {
	node = store.getNode(done.node.id);
	if (node && (node.status === 'ready' || node.status === 'failed')) break;
	await new Promise((resolve) => setTimeout(resolve, 500));
}
check('解析完成', node?.status === 'ready', `${node?.status} ${node?.error || ''}`);
check('时长对齐', (node?.durationMs ?? 0) >= 2500, `durationMs=${node?.durationMs}`);
check('分辨率对齐', node?.width === 1280 && node?.height === 720, `${node?.width}x${node?.height}`);

// 播放头尾各取一段，确认合并顺序没乱
const head = await request('GET', api(`/doc?id=${node.id}&action=play`), { extra: { range: 'bytes=0-255' } });
const tail = await request('GET', api(`/doc?id=${node.id}&action=play`), {
	extra: { range: `bytes=${bytes.length - 256}-${bytes.length - 1}` },
});
check('头部可取', head.status === 206 && head.body.length === 256, `status=${head.status} len=${head.body.length}`);
check('尾部可取', tail.status === 206 && tail.body.length === 256, `status=${tail.status} len=${tail.body.length}`);
check('尾部字节与原文件一致', tail.body.equals(bytes.subarray(bytes.length - 256)), 'tail mismatch');

server.close();
store.close();
fs.rmSync(root, { recursive: true, force: true });

if (failures.length) {
	console.log(`\n失败 ${failures.length} 项：`);
	for (const item of failures) console.log(` - ${item}`);
	process.exit(1);
}
console.log('\n全部通过 ✓');
