// ============================================================================
// 插件「装起来」的冒烟测试：用一个假 ctx 真的跑一遍 apply()。
//
// 这条用例的由来：kb_upload 上线时，uploader / pending 声明在 createRoutes 之后，
// 路由参数引用了它们 → ReferenceError（TDZ）→ apply() 抛错 → 整个插件一条路由都没注册，
// 面板上表现为「所有请求 404、知识库是空的」。
// 单元测试都是直接构造路由，绕过了 apply()，所以没抓到。
//
// 运行：ELECTRON_RUN_AS_NODE=1 "<NODE>" test/plugin-apply.mjs
// ============================================================================
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const failures = [];
function check(name, condition, detail = '') {
	if (condition) {
		console.log(`  ok   ${name}`);
		return;
	}
	failures.push(`${name} ${detail}`);
	console.log(`  FAIL ${name} ${detail}`);
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-kb-apply-'));
const registered = [];
const tools = [];
const logs = [];

const ctx = {
	get(name) {
		if (name === 'webServer') {
			return { getOrigin: () => 'http://127.0.0.1:1', register: (route) => registered.push(route) };
		}
		if (name === 'officeKit') return null;
		return undefined;
	},
	logger() {
		return {
			info: (msg) => logs.push(String(msg)),
			warn: (msg) => logs.push(String(msg)),
			error: (msg) => logs.push(String(msg)),
		};
	},
	inject(names, fn) {
		if (!names.includes('tools')) return;
		fn({ tools: { register: (tool) => tools.push(tool) }, effect: (run) => run() });
	},
	effect(fn) {
		const dispose = fn();
		return typeof dispose === 'function' ? dispose : () => {};
	},
};

console.log('\n[1] apply() 能否跑通');
let applyError = null;
try {
	const mod = await import('file:///C:/Users/AJ/Desktop/deepseek_harness/dsh-plugin-knowledge-base/index.js');
	const result = mod.apply(ctx, { root, maxFileBytes: 1 << 20 });
	if (result && typeof result.then === 'function') await result;
} catch (error) {
	applyError = error;
}
check('apply 没有抛错', applyError === null, applyError ? `${applyError.message}` : '');

console.log('\n[2] 路由注册齐了');
check('注册了路由', registered.length > 0, String(registered.length));
const paths = registered.map((route) => route.path);
for (const expected of ['/api/kb/v1/state', '/api/kb/v1/upload', '/api/kb/v1/pending', '/api/kb/v1/pending/confirm', '/api/kb/v1/pending/cancel']) {
	check(`有 ${expected}`, paths.includes(expected), paths.slice(0, 8).join(', '));
}

console.log('\n[3] 工具注册齐了');
const names = tools.map((tool) => tool.name);
for (const expected of ['kb_list', 'kb_search', 'kb_read', 'kb_upload']) {
	check(`有 ${expected}`, names.includes(expected), names.join(', '));
}

console.log('\n[4] 基础自检');
check('日志里说明库在哪', logs.some((line) => line.includes('root=')), logs.slice(-2).join(' | ').slice(0, 160));
check('节点库文件已建', ['kb.db'].every((file) => fs.existsSync(path.join(root, file))), fs.readdirSync(root).join(','));

// SQLite 的文件句柄在进程退出前不一定释放，Windows 上删不掉就算了
try {
	fs.rmSync(root, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
} catch { /* 临时目录，留系统清理 */ }

if (failures.length) {
	console.log(`\n失败 ${failures.length} 项：`);
	for (const item of failures) console.log(` - ${item}`);
	process.exit(1);
}
console.log('\n全部通过 ✓');
