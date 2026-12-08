// ============================================================================
// 自动字幕的端到端测试：
//  A. 视频自带字幕轨 → 入库后自动抽出来（不需要任何配置、不外发）
//  B. 没字幕轨 + 开了 ASR → 自动抽音轨、转写、带时间轴入库
// 运行：ELECTRON_RUN_AS_NODE=1 "<NODE>" test/asr.mjs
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
import { createAsrClient } from '../lib/asr.mjs';
import { createSettingsStore } from '../lib/settings.mjs';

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
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-kb-asr-'));
const store = openStore({ root, logger });
const embedder = createEmbedder({ config: { enabled: false }, logger });
const index = createIndex({ store, embedder });
const media = createMediaToolkit({ config: {}, logger });
const previewer = { supports: () => false, available: () => false, ensure: () => {}, ensurePages: () => {} };
const config = { parseConcurrency: 1, maxVideoBytes: 256 * 1024 * 1024 };

if (!media.available()) {
	console.log('  跳过：需要 ffmpeg');
	store.close();
	fs.rmSync(root, { recursive: true, force: true });
	process.exit(0);
}
const ffmpeg = media.describe().ffmpeg;

// 假的千问服务：/chat/completions + input_audio，只回整段文本（没有时间戳）
const qwenCalls = [];
const qwenServer = http.createServer((req, res) => {
	let size = 0;
	req.on('data', (chunk) => { size += chunk.length; });
	req.on('end', () => {
		qwenCalls.push({ url: req.url, size, auth: req.headers.authorization || '' });
		res.writeHead(200, { 'content-type': 'application/json' });
		res.end(JSON.stringify({
			choices: [{ message: { role: 'assistant', content: [{ text: '这是千问的第一句话。这是千问的第二句话。' }] } }],
		}));
	});
});
await new Promise((resolve) => qwenServer.listen(0, '127.0.0.1', resolve));

// 假的字节服务：/api/v3/auc/bigmodel/recognize/flash + 私有头，回 utterances 时间轴
const volcCalls = [];
const volcServer = http.createServer((req, res) => {
	let size = 0;
	req.on('data', (chunk) => { size += chunk.length; });
	req.on('end', () => {
		volcCalls.push({
			url: req.url, size,
			appKey: req.headers['x-api-app-key'] || '',
			accessKey: req.headers['x-api-access-key'] || '',
			resource: req.headers['x-api-resource-id'] || '',
		});
		res.writeHead(200, { 'content-type': 'application/json' });
		res.end(JSON.stringify({
			result: {
				text: '字节第一句。字节第二句。',
				utterances: [
					{ text: '字节第一句。', start_time: 1200, end_time: 2600 },
					{ text: '字节第二句。', start_time: 2700, end_time: 3900 },
				],
			},
		}));
	});
});
await new Promise((resolve) => volcServer.listen(0, '127.0.0.1', resolve));

// 假的 ASR 服务：回固定三句话 + 时间戳
const asrCalls = [];
const asrServer = http.createServer((req, res) => {
	let size = 0;
	req.on('data', (chunk) => { size += chunk.length; });
	req.on('end', () => {
		asrCalls.push({ url: req.url, size, auth: req.headers.authorization || '' });
		res.writeHead(200, { 'content-type': 'application/json' });
		res.end(JSON.stringify({
			text: '这是一段测试音频。讲的是知识库检索。最后一句结束。',
			segments: [
				{ id: 0, start: 0.5, end: 1.5, text: '这是一段测试音频。' },
				{ id: 1, start: 1.6, end: 2.6, text: '讲的是知识库检索。' },
				{ id: 2, start: 2.7, end: 3.4, text: '最后一句结束。' },
			],
		}));
	});
});
await new Promise((resolve) => asrServer.listen(0, '127.0.0.1', resolve));
const asrBase = `http://127.0.0.1:${asrServer.address().port}/v1`;

let asrEnabled = false;
const asr = createAsrClient({
	resolve: () => ({ enabled: asrEnabled, baseUrl: asrBase, model: 'whisper-large-v3', apiKey: 'test-key', language: 'zh' }),
	logger,
	media,
});
const pipeline = createPipeline({ store, index, embedder, logger, config, previewer, media, asr });

const kb = store.createKb({ id: 'k_asr0001', name: '媒体库', now: Date.now() });

function addMedia({ id, name, buffer, ext = 'mp4' }) {
	const filePath = path.join(store.filesDir, `${id}.${ext}`);
	fs.writeFileSync(filePath, buffer);
	store.createNode({
		id, kbId: kb.id, parentId: null, kind: 'doc', name, now: Date.now(),
		ext, mime: 'video/mp4', bytes: buffer.length, filePath, status: 'pending',
	});
	return filePath;
}

const baseVideo = path.join(root, 'base.mp4');
execFileSync(ffmpeg, ['-y', '-f', 'lavfi', '-i', 'testsrc=duration=4:size=320x240:rate=10',
	'-f', 'lavfi', '-i', 'sine=frequency=440:duration=4',
	'-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', baseVideo],
	{ stdio: 'pipe', timeout: 120_000 });

// ── A. 自带字幕轨 ──────────────────────────────────────────────
console.log('\n[A] 视频自带字幕轨 → 自动抽出');
{
	const srtPath = path.join(root, 'embedded.srt');
	fs.writeFileSync(srtPath, [
		'1', '00:00:00,500 --> 00:00:01,800', '这是内嵌字幕第一句。', '',
		'2', '00:00:02,000 --> 00:00:03,500', '这是内嵌字幕第二句。', '',
	].join('\n'), 'utf8');
	const withSubs = path.join(root, 'with-subs.mp4');
	execFileSync(ffmpeg, ['-y', '-i', baseVideo, '-i', srtPath, '-c', 'copy', '-c:s', 'mov_text', withSubs],
		{ stdio: 'pipe', timeout: 120_000 });
	const probe = await media.probe(withSubs);
	check('探测到字幕轨', probe.subtitleCount === 1, `subtitleCount=${probe.subtitleCount}`);

	addMedia({ id: 'd_asr0001', name: '带字幕.mp4', buffer: fs.readFileSync(withSubs) });
	await pipeline.ingest('d_asr0001');
	const node = store.getNode('d_asr0001');
	check('带字幕视频入库成功', node.status === 'ready', `${node.status} ${node.error || ''}`);
	check('自动挂上了字幕', node.hasSubtitle === true);
	const cues = store.raw.q(`SELECT COUNT(*) AS n FROM chunks WHERE node_id = ? AND start_ms IS NOT NULL`).get('d_asr0001')?.n ?? 0;
	check('字幕分块带时间轴', cues > 0, String(cues));
	const text = store.raw.q(`SELECT text FROM chunks WHERE node_id = ? AND start_ms IS NOT NULL LIMIT 1`).get('d_asr0001')?.text || '';
	check('分块内容来自内嵌字幕', /内嵌字幕/.test(text), text.slice(0, 60));
	check('内嵌字幕不需要调 ASR', asrCalls.length === 0, String(asrCalls.length));
}

// ── B. 无字幕轨 + 开 ASR ────────────────────────────────────────
console.log('\n[B] 无字幕轨 + 开 ASR → 自动转写');
{
	asrEnabled = true;
	asr.refresh();
	const plain = path.join(root, 'plain.mp4');
	execFileSync(ffmpeg, ['-y', '-i', baseVideo, '-c', 'copy', plain], { stdio: 'pipe', timeout: 120_000 });
	addMedia({ id: 'd_asr0002', name: '没字幕.mp4', buffer: fs.readFileSync(plain) });
	await pipeline.ingest('d_asr0002');
	const node = store.getNode('d_asr0002');
	check('无字幕视频入库成功', node.status === 'ready', `${node.status} ${node.error || ''}`);
	check('ASR 被调用了', asrCalls.length > 0, String(asrCalls.length));
	check('ASR 请求带了鉴权头', /^Bearer /.test(asrCalls[0]?.auth || ''), asrCalls[0]?.auth);
	check('自动挂上了转写字幕', node.hasSubtitle === true);
	const rows = store.raw.q(`SELECT heading, text, start_ms AS startMs FROM chunks
		WHERE node_id = ? AND start_ms IS NOT NULL ORDER BY start_ms`).all('d_asr0002');
	check('转写分块存在', rows.length > 0, String(rows.length));
	check('时间戳来自 ASR', rows[0]?.startMs === 500, String(rows[0]?.startMs));
	check('文本来自 ASR', /测试音频/.test(rows.map((row) => row.text).join(' ')), rows.map((row) => row.text).join(' ').slice(0, 60));
	const vtt = path.join(store.filesDir, 'd_asr0002.subtitle.vtt');
	check('生成了 WebVTT sidecar', fs.existsSync(vtt));
	if (fs.existsSync(vtt)) {
		check('VTT 含时间轴', /-->/ .test(fs.readFileSync(vtt, 'utf8')));
	}
}

// ── C. ASR 关了：无字幕视频照常入库 ─────────────────────────────
console.log('\n[C] ASR 关掉 → 没字幕也能入库');
{
	asrEnabled = false;
	asr.refresh();
	const plain2 = path.join(root, 'plain2.mp4');
	fs.copyFileSync(path.join(root, 'plain.mp4'), plain2);
	addMedia({ id: 'd_asr0003', name: '没字幕2.mp4', buffer: fs.readFileSync(plain2) });
	const before = asrCalls.length;
	await pipeline.ingest('d_asr0003');
	const node = store.getNode('d_asr0003');
	check('仍然入库成功', node.status === 'ready', `${node.status} ${node.error || ''}`);
	check('没有字幕也不报错', node.hasSubtitle === false);
	check('没有再调 ASR', asrCalls.length === before);
}

// ── D. ASR 报错：不影响播放 ────────────────────────────────────
console.log('\n[D] ASR 报错 → 视频依然可用');
{
	asrEnabled = true;
	const badAsr = createAsrClient({
		resolve: () => ({ enabled: true, baseUrl: 'http://127.0.0.1:9/v1', model: 'x', apiKey: 'k', language: 'zh' }),
		logger,
		media,
	});
	const pipeline2 = createPipeline({ store, index, embedder, logger, config, previewer, media, asr: badAsr });
	addMedia({ id: 'd_asr0004', name: '转写会挂.mp4', buffer: fs.readFileSync(path.join(root, 'plain.mp4')) });
	await pipeline2.ingest('d_asr0004');
	const node = store.getNode('d_asr0004');
	check('转写失败仍入库', node.status === 'ready', `${node.status} ${node.error || ''}`);
	check('错误信息留在节点上', /自动字幕失败/.test(node.error || ''), node.error || '(空)');
	check('没有字幕但可播放', node.hasSubtitle === false);
}

// ── E. 千问 ASR：chat/completions + input_audio，无时间戳按句估算 ──
console.log('\n[E] 千问 ASR（国内优先）');
{
	const qwenAsr = createAsrClient({
		resolve: () => ({
			provider: 'qwen', enabled: true,
			baseUrl: `http://127.0.0.1:${qwenServer.address().port}/compatible-mode/v1`,
			model: 'qwen3-asr-flash', apiKey: 'dash-key', language: 'zh',
		}),
		logger,
		media,
	});
	const pipelineQ = createPipeline({ store, index, embedder, logger, config, previewer, media, asr: qwenAsr });
	addMedia({ id: 'd_asr0005', name: '千问转写.mp4', buffer: fs.readFileSync(path.join(root, 'plain.mp4')) });
	await pipelineQ.ingest('d_asr0005');
	const node = store.getNode('d_asr0005');
	check('千问：视频入库成功', node.status === 'ready', `${node.status} ${node.error || ''}`);
	check('千问：调的是 chat/completions', /\/chat\/completions$/.test(qwenCalls[0]?.url || ''), qwenCalls[0]?.url);
	check('千问：请求带鉴权', /^Bearer /.test(qwenCalls[0]?.auth || ''), qwenCalls[0]?.auth);
	check('千问：自动挂上字幕', node.hasSubtitle === true);
	const rows = store.raw.q(`SELECT start_ms AS startMs, text FROM chunks
		WHERE node_id = ? AND start_ms IS NOT NULL ORDER BY start_ms`).all('d_asr0005');
	// 短句会被合并成一个检索块（60 秒 / 400 字以内），这里验证两句都在块里
	check('千问：两句都进了索引', /第一句话/.test(rows[0]?.text || '') && /第二句话/.test(rows[0]?.text || ''), rows[0]?.text);
	check('千问：有估算时间轴', (rows[0]?.startMs ?? -1) >= 0, String(rows[0]?.startMs));
	check('千问：时间轴递增', rows.every((row, i) => i === 0 || row.startMs > rows[i - 1].startMs), JSON.stringify(rows.map((r) => r.startMs)));
	check('千问：文本来自转写', /千问/.test(rows.map((r) => r.text).join(' ')), rows.map((r) => r.text).join(' ').slice(0, 60));
}

// ── F. 字节 ASR：flash 接口 + 私有头 + utterances 时间轴 ──
console.log('\n[F] 字节 豆包 ASR');
{
	const volcAsr = createAsrClient({
		resolve: () => ({
			provider: 'volc', enabled: true,
			baseUrl: `http://127.0.0.1:${volcServer.address().port}`,
			model: 'volc.bigasr.auc_turbo', apiKey: 'app123:token456', language: 'zh',
		}),
		logger,
		media,
	});
	const pipelineV = createPipeline({ store, index, embedder, logger, config, previewer, media, asr: volcAsr });
	addMedia({ id: 'd_asr0006', name: '字节转写.mp4', buffer: fs.readFileSync(path.join(root, 'plain.mp4')) });
	await pipelineV.ingest('d_asr0006');
	const node = store.getNode('d_asr0006');
	check('字节：视频入库成功', node.status === 'ready', `${node.status} ${node.error || ''}`);
	check('字节：调的是 flash 接口', /recognize\/flash$/.test(volcCalls[0]?.url || ''), volcCalls[0]?.url);
	check('字节：带了 appid 头', volcCalls[0]?.appKey === 'app123', volcCalls[0]?.appKey);
	check('字节：带了 token 头', volcCalls[0]?.accessKey === 'token456', volcCalls[0]?.accessKey);
	check('字节：带了 resource 头', volcCalls[0]?.resource === 'volc.bigasr.auc_turbo', volcCalls[0]?.resource);
	check('字节：自动挂上字幕', node.hasSubtitle === true);
	const rows = store.raw.q(`SELECT start_ms AS startMs, end_ms AS endMs, text FROM chunks
		WHERE node_id = ? AND start_ms IS NOT NULL ORDER BY start_ms`).all('d_asr0006');
	// 两句合成了一个块：起点取第一句 1200ms，终点取最后一句 3900ms
	check('字节：时间轴来自 utterances', rows[0]?.startMs === 1200 && rows[0]?.endMs === 3900, JSON.stringify(rows[0]));
	check('字节：两句都进了索引', /字节第一句/.test(rows[0]?.text || '') && /字节第二句/.test(rows[0]?.text || ''), rows[0]?.text);
}

// ── G. 「沿用连接」：语音转写复用向量的地址和 Key ──
console.log('\n[G] 语音转写沿用连接');
{
	const settingsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-kb-settings-'));
	const settings = createSettingsStore({ root: settingsRoot, logger: { warn: () => {} } });
	settings.saveEmbedding({ enabled: true, baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'text-embedding-v4', apiKey: 'shared-key-1234' });
	settings.saveAsr({ provider: 'qwen', useShared: true, enabled: true, model: 'qwen3-asr-flash' });
	const effective = settings.asrEffective();
	check('沿用：地址取向量的', effective.baseUrl === 'https://dashscope.aliyuncs.com/compatible-mode/v1', effective.baseUrl);
	check('沿用：Key 取向量的', effective.apiKey === 'shared-key-1234', effective.apiKey);
	check('沿用：模型用自己的', effective.model === 'qwen3-asr-flash', effective.model);
	check('沿用：provider 保留', effective.provider === 'qwen', effective.provider);

	settings.saveAsr({ useShared: false, provider: 'volc', baseUrl: 'https://openspeech.bytedance.com', model: 'volc.bigasr.auc_turbo', apiKey: 'app:tok' });
	const own = settings.asrEffective();
	check('不沿用：地址用自己的', own.baseUrl === 'https://openspeech.bytedance.com', own.baseUrl);
	check('不沿用：Key 用自己的', own.apiKey === 'app:tok', own.apiKey);

	const pub = settings.publicAsr({});
	check('界面拿得到 useShared', pub.useShared === false, String(pub.useShared));
	fs.rmSync(settingsRoot, { recursive: true, force: true });
}

// ── H. 老库迁移：chunks 缺 start_ms / end_ms 时要能自动补上 ──
console.log('\n[H] 老库补列');
{
	const legacyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-kb-legacy-'));
	const { DatabaseSync } = await import('node:sqlite');
	// 造一个「旧版」chunks 表：没有 start_ms / end_ms
	const legacyDb = new DatabaseSync(path.join(legacyRoot, 'kb.db'));
	legacyDb.exec(`CREATE TABLE chunks (
		id INTEGER PRIMARY KEY AUTOINCREMENT, node_id TEXT NOT NULL, kb_id TEXT NOT NULL,
		ord INTEGER NOT NULL, heading TEXT, page INTEGER,
		char_start INTEGER NOT NULL, char_end INTEGER NOT NULL, text TEXT NOT NULL)`);
	legacyDb.close();

	const legacyStore = openStore({ root: legacyRoot, logger });
	const columns = legacyStore.raw.q(`PRAGMA table_info(chunks)`).all().map((row) => row.name);
	check('迁移后 chunks 有 start_ms', columns.includes('start_ms'), columns.join(','));
	check('迁移后 chunks 有 end_ms', columns.includes('end_ms'), columns.join(','));
	// 真的能插带时间轴的块
	let insertError = '';
	try {
		legacyStore.raw.q(`INSERT INTO chunks (node_id, kb_id, ord, char_start, char_end, start_ms, end_ms, text)
			VALUES ('d_x', 'k_x', 0, 0, 3, 1000, 2000, '测试')`).run();
	} catch (error) {
		insertError = error instanceof Error ? error.message : String(error);
	}
	check('迁移后能插字幕块', insertError === '', insertError);
	legacyStore.close();
	fs.rmSync(legacyRoot, { recursive: true, force: true });
}

// ── I. 重新索引：已有字幕要重建索引，且不再调 ASR ──
console.log('\n[I] 重新索引不丢字幕');
{
	asrEnabled = true;
	asr.refresh();
	const before = asrCalls.length;
	const filePath = path.join(store.filesDir, 'd_asr0007.mp4');
	fs.copyFileSync(path.join(root, 'plain.mp4'), filePath);
	store.createNode({
		id: 'd_asr0007', kbId: kb.id, parentId: null, kind: 'doc', name: '重建索引.mp4',
		now: Date.now(), ext: 'mp4', mime: 'video/mp4', bytes: fs.statSync(filePath).size,
		filePath, status: 'pending',
	});
	await pipeline.ingest('d_asr0007');
	const first = store.raw.q(`SELECT COUNT(*) AS n FROM chunks WHERE node_id = ? AND start_ms IS NOT NULL`).get('d_asr0007')?.n ?? 0;
	check('首次入库有字幕块', first > 0, String(first));
	const callsAfterFirst = asrCalls.length;
	check('首次调用了 ASR', callsAfterFirst > before, `${before} → ${callsAfterFirst}`);

	// 模拟「右键重新索引」：再走一遍 ingest
	await pipeline.ingest('d_asr0007');
	const second = store.raw.q(`SELECT COUNT(*) AS n FROM chunks WHERE node_id = ? AND start_ms IS NOT NULL`).get('d_asr0007')?.n ?? 0;
	check('重新索引后字幕块还在', second > 0, String(second));
	check('重新索引没有重复调 ASR', asrCalls.length === callsAfterFirst, `${callsAfterFirst} → ${asrCalls.length}`);
	const chars = store.getNode('d_asr0007')?.chars ?? 0;
	const metaChars = store.raw.q(`SELECT length(text) AS n FROM doc_text WHERE node_id = ?`).get('d_asr0007')?.n ?? 0;
	check('chars 把字幕算进去了', chars > metaChars + 5, `chars=${chars} 元数据=${metaChars}`);
	const meta = store.raw.q(`SELECT COUNT(*) AS n FROM nodes WHERE id = ? AND duration_ms > 0`).get('d_asr0007')?.n ?? 0;
	check('时长已落库', meta === 1, String(meta));
}

qwenServer.close();
volcServer.close();
asrServer.close();
store.close();
fs.rmSync(root, { recursive: true, force: true });

if (failures.length) {
	console.log(`\n失败 ${failures.length} 项：`);
	for (const item of failures) console.log(` - ${item}`);
	process.exit(1);
}
console.log('\n全部通过 ✓');
