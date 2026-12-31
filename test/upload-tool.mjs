// ============================================================================
// kb_upload 的端到端测试：会话里上传文件 / 文本进知识库。
// 重点覆盖用户定的两条规矩：
//   ① 不确定放哪个库 → 返回 needsDecision，不写任何东西
//   ② 同名文件 → 返回 needsDecision=nameConflict，等用户选 覆盖/改名/跳过
// 运行：ELECTRON_RUN_AS_NODE=1 "<NODE>" test/upload-tool.mjs
// ============================================================================
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openStore } from '../lib/store.mjs';
import { createEmbedder, createIndex } from '../lib/index.mjs';
import { createPipeline } from '../lib/pipeline.mjs';
import { createLocalUploader } from '../lib/uploader.mjs';
import { createKnowledgeBaseTools } from '../lib/tools.mjs';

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
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-kb-uptool-'));
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-kb-src-'));
const store = openStore({ root, logger });
const embedder = createEmbedder({ config: { enabled: false }, logger });
const index = createIndex({ store, embedder });
const pipeline = createPipeline({
	store, index, embedder, logger, config: { parseConcurrency: 1 },
	previewer: { supports: () => false, available: () => false },
	vision: null,
});
const uploader = createLocalUploader({
	store,
	pipeline,
	previewer: { supports: () => false, available: () => false },
	vision: null,
	config: { maxFileBytes: 64 * 1024, maxVideoBytes: 1024 * 1024, maxAudioBytes: 512 * 1024 },
	logger,
});

const uploadTool = createKnowledgeBaseTools({ store, index, pipeline, uploader })
	.find((tool) => tool.name === 'kb_upload');
const uploadFields = uploadTool.output.schema.properties.uploaded.items.properties;

function checkUploadedFields(item) {
	for (const [key, value] of Object.entries(item)) {
		check(`uploaded[].${key} 符合输出声明`, uploadFields[key]?.type === typeof value, typeof value);
	}
}

function writeSource(name, content) {
	const p = path.join(work, name);
	fs.writeFileSync(p, content);
	return p;
}

// ── 1. 一个库都没有：必须问，不许自己建 ──────────────────────
console.log('\n[1] 没有知识库时先问');
{
	const r = await uploader.upload({ content: '# 测试\n\n正文', name: '测试.md' });
	check('返回 ok:false', r.ok === false, JSON.stringify(r).slice(0, 120));
	check('needsDecision=createLibrary', r.needsDecision === 'createLibrary', r.needsDecision);
	check('提示里说明要新建', /新建/.test(r.summary), r.summary);
	check('没有偷偷建库', store.listKbs().length === 0, String(store.listKbs().length));
}

// ── 2. 有库但没指定：列出候选，让用户选 ──────────────────────
console.log('\n[2] 有库但没指定时列候选');
{
	const kb = store.createKb({ id: 'k_up0001', name: '我的资料', now: Date.now() });
	store.createKb({ id: 'k_up0002', name: '项目库', now: Date.now() });
	const r = await uploader.upload({ content: 'x', name: 'a.md' });
	check('返回 ok:false', r.ok === false);
	check('needsDecision=pickLibrary', r.needsDecision === 'pickLibrary', r.needsDecision);
	check('列出 2 个库', (r.libraries || []).length === 2, JSON.stringify(r.libraries));
	check('提示里点名两个库', /我的资料/.test(r.summary) && /项目库/.test(r.summary), r.summary);
	check('没有写入任何文档', store.listNodes(kb.id).filter((n) => n.kind === 'doc').length === 0);
}

// ── 3. 按名字建库：重名必须拒绝 ──────────────────────────────
console.log('\n[3] 库名不能重复');
{
	const r = await uploader.upload({ content: 'x', name: 'b.md', kbName: '我的资料', createKb: true });
	check('同名库返回 ok:false', r.ok === false, JSON.stringify(r).slice(0, 120));
	check('needsDecision=libraryExists', r.needsDecision === 'libraryExists', r.needsDecision);
	check('提示说明名字不能重复', /不能重复/.test(r.summary), r.summary);
	check('库里仍然只有 2 个', store.listKbs().length === 2, String(store.listKbs().length));
}

// ── 4. 新建库并上传文本 ────────────────────────────────────
console.log('\n[4] 新建库 + 上传文本');
{
	const r = await uploader.upload({
		content: '# 会议纪要\n\n- 结论一\n- 结论二',
		name: '周会纪要.md',
		kbName: '会议记录',
		createKb: true,
		folder: '2026/12月',
	});
	check('上传成功', r.ok === true, JSON.stringify(r).slice(0, 160));
	check('确实建了库', r.created === true);
	checkUploadedFields(r.uploaded[0]);
	check('库名正确', r.kb?.name === '会议记录', r.kb?.name);
	check('路径是可读的名字路径', /2026 \/ 12月 \/ 周会纪要\.md$/.test(r.uploaded?.[0]?.path || ''), r.uploaded?.[0]?.path);
	const node = store.getNode(r.uploaded[0].nodeId);
	check('节点已就绪或在解析中', ['pending', 'ready', 'parsing'].includes(node.status), node.status);
}

// ── 5. 上传本地文件 ────────────────────────────────────────
console.log('\n[5] 上传本地文件');
{
	const p1 = writeSource('报告.md', '# 报告\n\n这里是正文内容，用来验证检索。');
	const p2 = writeSource('数据.csv', 'name,qty\nA,1\nB,2\n');
	const r = await uploader.upload({ paths: [p1, p2], kbId: 'k_up0001', wait: true });
	check('两个都上传成功', r.ok === true && r.uploaded.length === 2, JSON.stringify(r.uploaded?.map((i) => i.name)));
	for (const item of r.uploaded) checkUploadedFields(item);
	check('文件名保留', JSON.stringify(r.uploaded.map((i) => i.name).sort()) === JSON.stringify(['报告.md', '数据.csv'].sort()), JSON.stringify(r.uploaded.map((i) => i.name)));
	const ready = r.uploaded.every((i) => i.status === 'ready' || i.status === 'pending');
	check('状态合理', ready, JSON.stringify(r.uploaded.map((i) => i.status)));
}

// ── 6. 同内容去重 ──────────────────────────────────────────
console.log('\n[6] 同内容去重');
{
	const p = writeSource('重复.md', '# 重复内容\n\n同样的字节。');
	const a = await uploader.upload({ paths: [p], kbId: 'k_up0001' });
	check('第一次真的上传了', a.ok === true && a.uploaded.length === 1, JSON.stringify(a.uploaded));
	const b = await uploader.upload({ paths: [p], kbId: 'k_up0001' });
	check('第二次判定为已存在', b.ok === true && b.uploaded.length === 0, JSON.stringify(b.uploaded));
	check('去重列表里有它', (b.deduped || []).length === 1, JSON.stringify(b.deduped));
	check('复用了同一个节点', b.deduped?.[0]?.nodeId === a.uploaded[0].nodeId);
}

// ── 7. 同名文件：默认问，不自己改 ───────────────────────────
console.log('\n[7] 重名先问');
{
	const p = writeSource('同名.md', '# 第一版');
	await uploader.upload({ paths: [p], kbId: 'k_up0001', onConflict: 'rename' });
	const p2 = path.join(work, '同名.md');
	fs.writeFileSync(p2, '# 第二版（内容不同）');
	const r = await uploader.upload({ paths: [p2], kbId: 'k_up0001' });
	check('返回 ok:false', r.ok === false, JSON.stringify(r).slice(0, 120));
	check('needsDecision=nameConflict', r.needsDecision === 'nameConflict', r.needsDecision);
	check('列出了冲突文件名', (r.conflicts || [])[0]?.name === '同名.md', JSON.stringify(r.conflicts));
	check('第二轮没有写入', store.listNodes('k_up0001').filter((n) => n.name === '同名 (2).md').length === 0);

	const renamed = await uploader.upload({ paths: [p2], kbId: 'k_up0001', onConflict: 'rename' });
	check('改名后两份都在', renamed.ok === true && /同名 \(2\)\.md$/.test(renamed.uploaded[0].name), renamed.uploaded?.[0]?.name);
}

// ── 8. 覆盖 / 跳过 ────────────────────────────────────────
console.log('\n[8] 覆盖与跳过');
{
	const p = writeSource('覆盖我.md', '# 旧内容');
	const first = await uploader.upload({ paths: [p], kbId: 'k_up0001' });
	const p2 = path.join(work, '覆盖我.md');
	fs.writeFileSync(p2, '# 新内容，换了字节');
	const replaced = await uploader.upload({ paths: [p2], kbId: 'k_up0001', onConflict: 'replace' });
	check('覆盖成功', replaced.ok === true && replaced.uploaded.length === 1, JSON.stringify(replaced).slice(0, 140));
	check('旧节点已删除', !store.getNode(first.uploaded[0].nodeId));
	const p3 = path.join(work, '覆盖我.md');
	fs.writeFileSync(p3, '# 第三版，又不一样了');
	const skipped = await uploader.upload({ paths: [p3], kbId: 'k_up0001', onConflict: 'skip' });
	check('跳过时不计入上传', skipped.ok === true && skipped.uploaded.length === 0, JSON.stringify(skipped.uploaded));
	check('跳过原因写清楚', /同名/.test(skipped.skipped?.[0]?.reason || ''), JSON.stringify(skipped.skipped));
}

// ── 9. 非法来源 ──────────────────────────────────────────
console.log('\n[9] 非法来源');
{
	const missing = await uploader.upload({ paths: [path.join(work, '不存在.md')], kbId: 'k_up0001' });
	check('不存在的文件被记到 skipped', (missing.skipped || []).length === 1, JSON.stringify(missing.skipped));
	check('提示文件不存在', /不存在|权限/.test(missing.skipped?.[0]?.reason || ''), missing.skipped?.[0]?.reason);

	const dir = await uploader.upload({ paths: [work], kbId: 'k_up0001' });
	check('文件夹被拒绝', /文件夹/.test(dir.skipped?.[0]?.reason || ''), JSON.stringify(dir.skipped));

	const bad = await uploader.upload({ content: 'x', name: 'evil.exe', kbId: 'k_up0001' });
	check('不支持的扩展名被拒绝', /不支持/.test(bad.skipped?.[0]?.reason || ''), JSON.stringify(bad.skipped));
}

// ── 10. 超过大小上限 ──────────────────────────────────────
console.log('\n[10] 大小上限');
{
	const big = writeSource('大文件.txt', 'x'.repeat(65 * 1024));
	const r = await uploader.upload({ paths: [big], kbId: 'k_up0001' });
	check('超限被拒绝', (r.skipped || []).length === 1, JSON.stringify(r.uploaded));
	check('提示含上限', /上限/.test(r.skipped?.[0]?.reason || ''), r.skipped?.[0]?.reason);
}

store.close();
fs.rmSync(root, { recursive: true, force: true });
fs.rmSync(work, { recursive: true, force: true });

if (failures.length) {
	console.log(`\n失败 ${failures.length} 项：`);
	for (const item of failures) console.log(` - ${item}`);
	process.exit(1);
}
console.log('\n全部通过 ✓');
