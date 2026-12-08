// ============================================================================
// HTTP 层集成测试：真起一个 http server，把插件的路由挂上去，
// 走一遍「上传 mp4 → 读元数据 → Range 播放 → 取封面」，验证视频音频的对外接口。
// 运行：ELECTRON_RUN_AS_NODE=1 "<NODE>" test/media-http.mjs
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
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-kb-http-'));
const store = openStore({ root, logger });
const embedder = createEmbedder({ config: { enabled: false }, logger });
const index = createIndex({ store, embedder });
const media = createMediaToolkit({ config: {}, logger });
const config = { parseConcurrency: 1, maxFileBytes: 8 * 1024 * 1024, maxVideoBytes: 64 * 1024 * 1024, maxAudioBytes: 32 * 1024 * 1024 };
const previewer = createPreviewer({ store, getOfficeKit: () => undefined, logger });
const pipeline = createPipeline({ store, index, embedder, logger, config, previewer, media });
const exam = createExam({ store, logger });
const chunked = createChunkedUpload({ store, config, logger });

let origin = '';
const webServer = { getOrigin: () => origin, register: () => {} };
const { routes } = createRoutes({
	store, index, pipeline, embedder, vision: null, settings: null, config, logger,
	webServer, token: 'test-token', previewer, exam, media, chunked,
});

// 最小路由分发：只按 exact path 匹配
const server = http.createServer((req, res) => {
	const url = new URL(req.url, 'http://local');
	const route = routes.find((item) => item.path === url.pathname);
	if (!route) {
		res.writeHead(404).end('no route');
		return;
	}
	Promise.resolve(route.handler(req, res)).catch((error) => {
		if (!res.headersSent) res.writeHead(500).end(String(error?.message || error));
	});
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
origin = `http://127.0.0.1:${server.address().port}`;
console.log(`  server ${origin}`);

const api = (p) => `${origin}/api/kb/v1${p}`;
const headers = { 'x-kb-client': '1' };

function request(method, url, { body = null, extra = {} } = {}) {
	return new Promise((resolve, reject) => {
		const req = http.request(url, { method, headers: { ...headers, ...extra } }, (res) => {
			const chunks = [];
			res.on('data', (chunk) => chunks.push(chunk));
			res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
		});
		req.on('error', reject);
		if (body) req.write(body);
		req.end();
	});
}

const probe = media.describe();
check('ffmpeg 可用（否则本测试跳过部分断言）', true, probe.available ? '' : '(未安装)');

const kbRes = await request('POST', api('/node'), {
	body: JSON.stringify({ action: 'create-kb', name: '媒体测试' }),
	extra: { 'content-type': 'application/json' },
});
check('create-kb 成功', kbRes.status === 200, `status=${kbRes.status}`);
const kbId = JSON.parse(kbRes.body.toString()).kbId;

if (!probe.available) {
	console.log('  跳过：需要 ffmpeg 生成测试媒体');
	store.close();
	fs.rmSync(root, { recursive: true, force: true });
	server.close();
	console.log('\n跳过（无 ffmpeg）');
	process.exit(0);
}

const sample = path.join(root, 'sample.mp4');
execFileSync(probe.ffmpeg, ['-y', '-f', 'lavfi', '-i', 'testsrc=duration=2:size=320x240:rate=10',
	'-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
	'-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', sample],
	{ stdio: 'pipe', timeout: 60_000 });
const sampleBytes = fs.readFileSync(sample);

// 上传（原始字节 + x-kb-filename，和面板走的是同一条通道）
const uploadRes = await request('POST', api(`/upload?kb=${kbId}`), {
	body: sampleBytes,
	extra: { 'x-kb-filename': encodeURIComponent('演示片段.mp4'), 'content-type': 'video/mp4' },
});
check('上传 mp4 成功', uploadRes.status === 200, `status=${uploadRes.status} ${uploadRes.body.toString().slice(0, 120)}`);
const uploaded = JSON.parse(uploadRes.body.toString());
const docId = uploaded.node?.id || uploaded.id;
check('返回了 docId', Boolean(docId), JSON.stringify(uploaded).slice(0, 160));

// 等解析（探针 + 封面）
let node = null;
for (let i = 0; i < 40; i += 1) {
	node = store.getNode(docId);
	if (node && (node.status === 'ready' || node.status === 'failed')) break;
	await new Promise((resolve) => setTimeout(resolve, 500));
}
check('入库后解析完成', node?.status === 'ready', `${node?.status} ${node?.error || ''}`);
check('时长已探测', (node?.durationMs ?? 0) > 1000, `durationMs=${node?.durationMs}`);
check('分辨率已探测', node?.width === 320 && node?.height === 240, `${node?.width}x${node?.height}`);

// 播放：Range 请求必须 206
const play = await request('GET', api(`/doc?id=${docId}&action=play`), { extra: { range: 'bytes=0-1023' } });
check('播放返回 206', play.status === 206, `status=${play.status}`);
check('返回了分段长度', play.body.length === 1024, `len=${play.body.length}`);
check('content-range 正确', /^bytes 0-1023\//.test(String(play.headers['content-range'] || '')), String(play.headers['content-range']));
check('content-type 是 video/mp4', String(play.headers['content-type']).startsWith('video/mp4'), String(play.headers['content-type']));

// 不带头也能播（<video> 带不了自定义头）：走令牌
const byToken = await request('GET', api(`/doc?id=${docId}&action=play&t=test-token`));
check('令牌通道可播放', byToken.status === 200, `status=${byToken.status}`);
check('令牌通道支持整段', byToken.body.length === sampleBytes.length, `len=${byToken.body.length}/${sampleBytes.length}`);

// 封面
const poster = await request('GET', api(`/doc?id=${docId}&action=poster&t=test-token`));
check('封面可取', poster.status === 200 && String(poster.headers['content-type']).startsWith('image/'), `status=${poster.status}`);

// 超过视频上限要拒绝（把上限压小再传一次）
const bigConfig = { ...config, maxVideoBytes: 1024 };
const routes2 = createRoutes({
	store, index, pipeline, embedder, vision: null, settings: null, config: bigConfig, logger,
	webServer, token: 'test-token', previewer, exam, media, chunked,
}).routes;
const server2 = http.createServer((req, res) => {
	const url = new URL(req.url, 'http://local');
	const route = routes2.find((item) => item.path === url.pathname);
	if (!route) return res.writeHead(404).end('no route');
	return Promise.resolve(route.handler(req, res));
});
await new Promise((resolve) => server2.listen(0, '127.0.0.1', resolve));
const api2 = (p) => `http://127.0.0.1:${server2.address().port}/api/kb/v1${p}`;
const tooBig = await request('POST', api2(`/upload?kb=${kbId}`), {
	body: sampleBytes,
	extra: { 'x-kb-filename': encodeURIComponent('超限视频.mp4'), 'content-type': 'video/mp4' },
});
check('超过上限被拒绝（413）', tooBig.status === 413, `status=${tooBig.status} ${tooBig.body.toString().slice(0, 80)}`);
server2.close();

// ── 分片上传：init → chunk（含重复上报 resume）→ complete ────────────
const initRes = await request('POST', api('/upload/init'), {
	body: JSON.stringify({ kbId, parentId: null, name: '分片上传.mp4', size: sampleBytes.length }),
	extra: { 'content-type': 'application/json' },
});
check('init 返回会话', initRes.status === 200, `status=${initRes.status} ${initRes.body.toString().slice(0, 120)}`);
const session = JSON.parse(initRes.body.toString());
check('init 给出分片数', session.parts === 1, `parts=${session.parts}`);
check('init 给出分片大小', session.chunkSize === 8 * 1024 * 1024, `chunkSize=${session.chunkSize}`);

const chunkRes = await request('POST', api(`/upload/chunk?uploadId=${session.uploadId}&index=0`), {
	body: sampleBytes,
	extra: { 'content-type': 'application/octet-stream' },
});
check('上传分片成功', chunkRes.status === 200, `status=${chunkRes.status} ${chunkRes.body.toString().slice(0, 120)}`);

// 同一片重传应该被覆盖（断点续传会重发最后一片）
const again = await request('POST', api(`/upload/chunk?uploadId=${session.uploadId}&index=0`), {
	body: sampleBytes,
	extra: { 'content-type': 'application/octet-stream' },
});
check('分片重传幂等', again.status === 200, `status=${again.status}`);

const completeRes = await request('POST', api('/upload/complete'), {
	body: JSON.stringify({ uploadId: session.uploadId }),
	extra: { 'content-type': 'application/json' },
});
check('complete 成功', completeRes.status === 200, `status=${completeRes.status} ${completeRes.body.toString().slice(0, 160)}`);
const completed = JSON.parse(completeRes.body.toString());
const chunkedDocId = completed.node?.id;
check('分片合并后有 docId', Boolean(chunkedDocId));
check('分片合并后大小正确', completed.node?.bytes === sampleBytes.length, `${completed.node?.bytes}/${sampleBytes.length}`);

let chunkedNode = null;
for (let i = 0; i < 40; i += 1) {
	chunkedNode = store.getNode(chunkedDocId);
	if (chunkedNode && (chunkedNode.status === 'ready' || chunkedNode.status === 'failed')) break;
	await new Promise((resolve) => setTimeout(resolve, 500));
}
check('分片入库后解析完成', chunkedNode?.status === 'ready', `${chunkedNode?.status} ${chunkedNode?.error || ''}`);
check('分片入库有时长', (chunkedNode?.durationMs ?? 0) > 1000, `durationMs=${chunkedNode?.durationMs}`);

// 同内容再传一次：应提示 duplicated 且不新建节点
const init2 = JSON.parse((await request('POST', api('/upload/init'), {
	body: JSON.stringify({ kbId, parentId: null, name: '重复.mp4', size: sampleBytes.length }),
	extra: { 'content-type': 'application/json' },
})).body.toString());
await request('POST', api(`/upload/chunk?uploadId=${init2.uploadId}&index=0`), {
	body: sampleBytes,
	extra: { 'content-type': 'application/octet-stream' },
});
const dupRes = JSON.parse((await request('POST', api('/upload/complete'), {
	body: JSON.stringify({ uploadId: init2.uploadId }),
	extra: { 'content-type': 'application/json' },
})).body.toString());
check('同内容重复上传被识别', dupRes.duplicated === true, JSON.stringify(dupRes).slice(0, 120));
check('重复上传复用旧节点', dupRes.node?.id === chunkedDocId, `${dupRes.node?.id} vs ${chunkedDocId}`);

// 缺分片时 complete 应报错
const init3 = JSON.parse((await request('POST', api('/upload/init'), {
	body: JSON.stringify({ kbId, parentId: null, name: '没传完.mp4', size: sampleBytes.length }),
	extra: { 'content-type': 'application/json' },
})).body.toString());
const badComplete = await request('POST', api('/upload/complete'), {
	body: JSON.stringify({ uploadId: init3.uploadId }),
	extra: { 'content-type': 'application/json' },
});
check('缺分片时 complete 被拒绝', badComplete.status === 400, `status=${badComplete.status}`);
await request('POST', api('/upload/abort'), {
	body: JSON.stringify({ uploadId: init3.uploadId }),
	extra: { 'content-type': 'application/json' },
});

// ── 字幕：挂到媒体上 → 检索带时间轴 → VTT → 移除 ──────────────────
const SRT = [
	'1', '00:00:01,000 --> 00:00:04,500', '这一段讲原版式阅读，看到的是排版本身。', '',
	'2', '00:00:05,000 --> 00:00:08,000', '这一段讲中文检索，两个字也能命中。', '',
	'3', '00:00:09,000 --> 00:00:12,500', '最后讲带出处的回答，能点回原文核对。', '',
].join('\n');

const attachRes = await request('POST', api(`/doc?id=${docId}&action=attach`), {
	body: Buffer.from(SRT, 'utf8'),
	extra: { 'x-kb-filename': encodeURIComponent('演示片段.srt'), 'content-type': 'application/x-subrip' },
});
check('挂字幕成功', attachRes.status === 200, `status=${attachRes.status} ${attachRes.body.toString().slice(0, 160)}`);
const attached = JSON.parse(attachRes.body.toString());
check('字幕解析出 3 条 cue', attached.cues === 3, JSON.stringify(attached));
check('节点标记了有字幕', store.getNode(docId).hasSubtitle === true);

const hitRes = await request('GET', api('/search?q=' + encodeURIComponent('原版式阅读') + '&limit=5&kb=' + kbId));
const hits = JSON.parse(hitRes.body.toString()).hits || [];
const timedHit = hits.find((hit) => hit.nodeId === docId && hit.startMs !== null && hit.startMs !== undefined);
check('检索命中带时间轴', Boolean(timedHit), JSON.stringify(hits.slice(0, 2)).slice(0, 200));
check('时间轴是 1 秒', timedHit?.startMs === 1000, String(timedHit?.startMs));

const subRes = await request('GET', api(`/doc?id=${docId}&action=subtitle&t=test-token`));
check('字幕接口返回 VTT', subRes.status === 200 && /^WEBVTT/.test(subRes.body.toString()), `status=${subRes.status}`);
check('VTT 内容是 text/vtt', String(subRes.headers['content-type']).includes('text/vtt'), String(subRes.headers['content-type']));

const detachRes = await request('POST', api(`/doc?id=${docId}&action=detachsub`));
check('移除字幕成功', detachRes.status === 200, `status=${detachRes.status}`);
check('移除后标记清空', store.getNode(docId).hasSubtitle === false);
const chunkTimes = store.raw.q(`SELECT COUNT(*) AS n FROM chunks WHERE node_id = ? AND start_ms IS NOT NULL`).get(docId)?.n ?? 0;
check('移除后字幕分块被清掉', chunkTimes === 0, String(chunkTimes));
const metaLeft = store.raw.q(`SELECT COUNT(*) AS n FROM chunks WHERE node_id = ?`).get(docId)?.n ?? 0;
check('移除后元数据分块还在', metaLeft > 0, String(metaLeft));

server.close();
store.close();
fs.rmSync(root, { recursive: true, force: true });

if (failures.length) {
	console.log(`\n失败 ${failures.length} 项：`);
	for (const item of failures) console.log(` - ${item}`);
	process.exit(1);
}
console.log('\n全部通过 ✓');
