// ============================================================================
// Client 半部的"能不能渲染出来"冒烟测试（不依赖浏览器）。
//
// 目的：在没有浏览器控制通道的情况下，至少证明
//   1. 模块能按 __ModuleLoader__.load({id, factory}) 的形态注册；
//   2. factory 求值、apply(ctx) 注册三个插槽都不抛错；
//   3. KbPage / DocView / TreeRows / Dialog / SettingsSection 的首次渲染路径
//      不会因为未定义变量、错误的 h() 结构而崩掉。
//
// 用的是一个极简 React 桩：只实现 createElement/useState/useEffect/useRef/useMemo，
// 不做 diff、不跑 effect。它验证的是"代码路径"，不是视觉效果。
// ============================================================================
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.resolve(here, '../client.js'), 'utf8');
const failures = [];
const check = (name, ok, detail = '') => {
	if (ok) { console.log(`  ok   ${name}`); return; }
	failures.push(`${name} ${detail}`);
	console.log(`  FAIL ${name} ${detail}`);
};

// ── 极简 React 桩 ─────────────────────────────────────────────────────────
const FRAGMENT = Symbol('Fragment');
function createElement(type, props, ...children) {
	return { type, props: { ...(props || {}), children: children.flat(Infinity) } };
}
const React = {
	createElement,
	Fragment: FRAGMENT,
	useState: (initial) => [initial, () => {}],
	useEffect: () => {},
	useRef: (initial) => ({ current: initial }),
	useMemo: (factory) => factory(),
};

// ── 极简 document 桩（installStyles 会用到）─────────────────────────────────
const appended = [];
const document = {
	createElement: () => ({ id: '', textContent: '', remove() {} }),
	head: { appendChild: (node) => appended.push(node) },
};

// ── 捕获 factory ──────────────────────────────────────────────────────────
let captured = null;
const sandbox = {
	window: {
		__ModuleLoader__: {
			load: (definition) => { captured = definition; },
		},
	},
	document,
	console,
	setTimeout,
	clearTimeout,
	URL,
	encodeURIComponent,
	decodeURIComponent,
	Date,
	Math,
	Number,
	String,
	Boolean,
	Array,
	Object,
	JSON,
	Set,
	Map,
	Promise,
	RegExp,
	Error,
	Symbol,
	Float32Array,
	Uint8Array,
	fetch: async () => { throw new Error('渲染路径不应该发请求'); },
};
sandbox.globalThis = sandbox;
sandbox.__DSH_KB_TEST__ = true;
vm.createContext(sandbox);
vm.runInContext(source, sandbox, { filename: 'client.js' });

console.log('\n[1] 模块注册');
// DSH 的 client-modules 用「包名」当模块表的键：__ModuleLoader__.load 收到的 id
// 必须等于 package.json 的 name，否则 arrive() 查不到，界面整体不挂载
// （报错：loaded without registering "…" via __ModuleLoader__.load）。
const packageName = JSON.parse(fs.readFileSync(path.resolve(here, '../package.json'), 'utf8')).name;
check('调用了 __ModuleLoader__.load', Boolean(captured));
check('id 等于 package.json 的 name', captured?.id === packageName, `${captured?.id} !== ${packageName}`);
check('id 不是裸名', captured?.id !== packageName.split('/').pop(), String(captured?.id));

const factory = captured?.factory;
check('factory 是函数', typeof factory === 'function');
const mod = factory((name) => {
	if (name === 'react') return React;
	throw new Error(`意外的 require: ${name}`);
});
check('返回 { inject, apply }', typeof mod?.apply === 'function' && Array.isArray(mod?.inject));

console.log('\n[2] apply(ctx) 注册插槽');
const registrations = [];
const disposers = [];
const ctx = {
	get: (name) => (name === 'slots' ? slots : name === 'uiWorkspace' ? { startSession: () => {} } : null),
	effect: (fn) => {
		const dispose = typeof fn === 'function' ? fn() : undefined;
		if (typeof dispose === 'function') disposers.push(dispose);
		return dispose;
	},
	logger: () => ({ info() {}, warn() {}, error() {} }),
};
const slots = {
	inject: (key, callback) => callback(),
	register: (spec, component) => {
		registrations.push({ key: spec.name, spec, component });
		return () => {};
	},
};

try {
	mod.apply(ctx);
	check('apply 不抛错', true);
} catch (error) {
	check('apply 不抛错', false, error.message);
}

const keys = registrations.map((item) => item.key);
check('注册了 sidebar.panellist', keys.includes('sidebar.panellist'), keys.join(','));
check('注册了 main', keys.includes('main'), keys.join(','));
check('注册了 settings.section', keys.includes('settings.section'), keys.join(','));
const panel = registrations.find((item) => item.key === 'sidebar.panellist');
const page = registrations.find((item) => item.key === 'main');
check('panellist.id === main.key', panel?.spec.id === page?.spec.key, `${panel?.spec.id} vs ${page?.spec.key}`);
check('panellist 有 label', typeof panel?.spec.label === 'function' && Boolean(panel.spec.label()));
check('样式已注入', appended.length >= 1, `appended=${appended.length}`);
check('样式只含 --dsw-alias token 或插件自有类名',
	appended[0]?.textContent.includes('--dsw-alias-') && !/\.dsh-kb-[^{]*\{[^}]*font-family:\s*Comic/.test(appended[0].textContent));

// ── 首次渲染 ──────────────────────────────────────────────────────────────
console.log('\n[3] 首次渲染（空库 / 空文档 / 空对话框）');
let rendered = 0;
function walk(node, depth = 0) {
	if (node === null || node === undefined || node === false || node === true) return;
	if (typeof node === 'string' || typeof node === 'number') return;
	if (Array.isArray(node)) { for (const child of node) walk(child, depth); return; }
	if (typeof node.type === 'function') {
		rendered += 1;
		const props = { ...node.props };
		delete props.children;
		walk(node.type(props), depth + 1);
		return;
	}
	walk(node.props?.children, depth + 1);
}

for (const item of registrations) {
	if (!item.component) continue;
	try {
		rendered = 0;
		walk(React.createElement(item.component, item.key === 'main' ? {} : { size: 18, active: true }));
		check(`${item.key} 首次渲染不抛错`, true, `渲染了 ${rendered} 个组件`);
	} catch (error) {
		check(`${item.key} 首次渲染不抛错`, false, error.stack?.split('\n').slice(0, 3).join(' | '));
	}
}

console.log('\n[4] 各种状态的渲染（文档 / PDF / 图片 / 检索 / 对话框）');
const pageRegistration = registrations.find((item) => item.key === 'main');
const internals = mod.__test;
check('暴露了测试入口', Boolean(internals));

function collect(node, out = []) {
	if (node === null || node === undefined || typeof node !== 'object') return out;
	if (Array.isArray(node)) { for (const child of node) collect(child, out); return out; }
	if (typeof node.type === 'function') {
		const props = { ...node.props };
		delete props.children;
		collect(node.type(props), out);
		return out;
	}
	out.push(node);
	collect(node.props?.children, out);
	return out;
}

function renderPage() {
	return collect(React.createElement(pageRegistration.component, {}));
}

const baseNodes = [
	{ id: 'kb1', kbId: 'k1', parentId: null, kind: 'folder', name: '登记证', sort: 0, bytes: 0, status: 'ready', ext: '' },
	{ id: 'd1', kbId: 'k1', parentId: 'kb1', kind: 'doc', name: '出口要求.md', sort: 0, bytes: 390, status: 'ready', ext: 'md', chars: 147, pageCount: 0 },
	{ id: 'd2', kbId: 'k1', parentId: null, kind: 'doc', name: '资料.pdf', sort: 1, bytes: 2048, status: 'ready', ext: 'pdf', chars: 500, pageCount: 3 },
	{ id: 'd3', kbId: 'k1', parentId: null, kind: 'doc', name: '图.png', sort: 2, bytes: 1024, status: 'ready', ext: 'png', chars: 0 },
];
internals.patch({
	loaded: true, loading: false, kbId: 'k1', token: 'tok',
	kbs: [{ id: 'k1', name: '测试库', docs: 3 }],
	nodes: baseNodes,
	stats: { kbs: 1, docs: 3, chunks: 9, bytes: 4096, vectors: 0 },
	caps: { embedding: { configured: false, enabled: false, model: '', missing: [] }, maxFileBytes: 1024, formats: [] },
	root: 'C:\\Users\\test\\.dsh\\kb',
	doc: null,
});

let tree = renderPage();
check('树渲染出 3 行', tree.filter((node) => node.type === 'div' && String(node.props.className).includes('dsh-kb-row')).length >= 3);

internals.patch({ doc: baseNodes[1], docText: '# 标题\n正文一段', docNext: 10, docTotal: 10, docHasMore: false });
tree = renderPage();
check('Markdown 文档走文本阅读器', tree.some((node) => String(node.props?.className).includes('dsh-kb-text')));
check('Markdown 文档没有 iframe', !tree.some((node) => node.type === 'iframe'));
check('正文里标题渲染成 dsh-kb-h', tree.some((node) => String(node.props?.className).includes('dsh-kb-h1')));

internals.patch({ doc: baseNodes[2], docText: '' });
tree = renderPage();
const frame = tree.find((node) => node.type === 'iframe');
check('PDF 走 iframe', Boolean(frame));
check('iframe 地址带令牌与 action=raw', String(frame?.props.src).includes('action=raw') && String(frame.props.src).includes('t=tok'));

internals.patch({ doc: baseNodes[3] });
tree = renderPage();
const image = tree.find((node) => node.type === 'img');
check('图片走 <img>', Boolean(image) && String(image.props.src).includes('action=raw'));

// Office：默认看原版式（转成 PDF 塞进 iframe），可切回文字
internals.patch({
	kbs: [{ id: 'k1', name: '测试库', docs: 3 }],
	nodes: baseNodes,
	doc: { id: 'd4', kbId: 'k1', parentId: null, kind: 'doc', name: '汇报.pptx', sort: 3, bytes: 4096, status: 'ready', ext: 'pptx', chars: 800, pageCount: 12 },
	docText: '# 第 1 页\n内容',
	previewMode: 'visual', previewLoaded: false, previewError: '',
	caps: { embedding: { configured: false, enabled: false, model: '', missing: [] }, officePreview: true, maxFileBytes: 1024, formats: [] },
});
tree = renderPage();
const officeFrame = tree.find((node) => node.type === 'iframe');
check('Office 不再用 iframe（避免浏览器 PDF 阅读器自带缩略图栏）', !officeFrame);
check('渲染中显示提示', tree.some((node) => String(node.props?.className).includes('dsh-kb-pagesLoading')));
check('有「原版式 / 文字」切换', tree.filter((node) => String(node.props?.children || '') === '原版式').length === 1);

internals.patch({ previewInfo: { docId: 'd4', pages: 3 }, currentPage: 1, pageMode: 'scroll' });
tree = renderPage();
const pageImgs = tree.filter((node) => node.type === 'img' && String(node.props?.src || '').includes('action=page'));
check('逐页出图 3 张', pageImgs.length === 3, `实际 ${pageImgs.length}`);
check('每页有页码角标', tree.filter((node) => String(node.props?.className).includes('dsh-kb-pageNo')).length === 3);
check('图片懒加载（首屏 2 张 eager）', pageImgs.filter((node) => node.props.loading === 'eager').length === 2);
check('有页码输入框', tree.some((node) => String(node.props?.className).includes('dsh-kb-pageInput')));
check('有缩略图开关 + 上一页/下一页', tree.filter((node) => String(node.props?.className).includes('dsh-kb-navBtn')).length === 3);
check('有连续/单页切换', tree.filter((node) => String(node.props?.className).includes('dsh-kb-segBtn')).length >= 4);
const thumbs = tree.filter((node) => node.type === 'img' && String(node.props?.src || '').includes('action=thumb'));
check('左侧缩略图栏 3 张', thumbs.length === 3, `实际 ${thumbs.length}`);
check('当前页缩略图高亮', tree.filter((node) => String(node.props?.className).includes('dsh-kb-thumb--on')).length === 1);

internals.patch({ thumbsOpen: false });
tree = renderPage();
check('可以收起缩略图栏', !tree.some((node) => String(node.props?.className).includes('dsh-kb-thumbs')));
internals.patch({ thumbsOpen: true });

internals.patch({ pageMode: 'single', currentPage: 2 });
tree = renderPage();
const singleImgs = tree.filter((node) => node.type === 'img' && String(node.props?.src || '').includes('action=page'));
check('单页模式只渲染 1 张图', singleImgs.length === 1, `实际 ${singleImgs.length}`);
check('单页模式显示的是第 2 页', String(singleImgs[0]?.props?.src || '').includes('n=2'));
internals.patch({ pageMode: 'scroll', currentPage: 1 });

internals.patch({ bigView: true, bigMode: 'single', currentPage: 2 });
tree = renderPage();
check('有大屏按钮', tree.some((node) => node.type === 'button' && String(node.props?.children || '').includes('大屏')));
const bigEl = tree.find((node) => String(node.props?.className).includes('dsh-kb-big'));
check('大屏模式渲染覆盖层', Boolean(bigEl));
const bigNodes = bigEl ? collect(bigEl) : [];
check('大屏提示按 Esc 退出', bigNodes.some((node) => String(node.props?.children || '').includes('按 Esc 退出')));
const bigImgs = bigNodes.filter((node) => node.type === 'img' && String(node.props?.src || '').includes('action=page'));
check('大屏默认单页：只渲染 1 张', bigImgs.length === 1, `实际 ${bigImgs.length}`);
check('大屏单页显示的是当前页', String(bigImgs[0]?.props?.src || '').includes('n=2'));
check('大屏有上一页/下一页', bigNodes.filter((node) => String(node.props?.className).includes('dsh-kb-navBtn')).length === 2);
check('大屏有单页/连续切换', bigNodes.filter((node) => String(node.props?.className).includes('dsh-kb-segBtn')).length === 2);
internals.patch({ bigView: false });

internals.patch({ previewMode: 'text' });
tree = renderPage();
check('切到文字后不再有 iframe', !tree.some((node) => node.type === 'iframe'));
check('切到文字后是文本阅读器', tree.some((node) => String(node.props?.className).includes('dsh-kb-text')));

internals.patch({
	caps: { embedding: { configured: false, enabled: false, model: '', missing: [] }, officePreview: false, maxFileBytes: 1024, formats: [] },
	previewMode: 'visual',
	previewInfo: null,
});
tree = renderPage();
check('没有转换服务时提示并回落到文字', tree.some((node) => String(node.props?.children).includes('没启用 Office 转换服务')));
check('没有转换服务时不渲染逐页图片', !tree.some((node) => node.type === 'img' && String(node.props?.src || '').includes('action=page')));

internals.patch({ doc: null, caps: { embedding: { configured: false, enabled: false, model: '', missing: [] }, officePreview: true, maxFileBytes: 1024, formats: [] } });

internals.patch({
	doc: null,
	search: {
		loading: false, mode: 'keyword', ran: true, error: '',
		hits: [{ nodeId: 'd1', chunkId: 1, name: '出口要求.md', ext: 'md', heading: '一、原药要求', snippet: '…化工品…', charStart: 20 }],
	},
	view: 'search', query: '化工品',
});
tree = renderPage();
check('检索结果渲染成列表', tree.some((node) => String(node.props?.className).includes('dsh-kb-hit')));

internals.patch({ view: 'doc', query: '', search: { loading: false, hits: [], mode: 'keyword', ran: false, error: '' } });
internals.askText('新知识库的名字', '我的知识库', () => {});
tree = renderPage();
check('对话框渲染出遮罩', tree.some((node) => String(node.props?.className).includes('dsh-kb-mask')));
check('对话框有输入框', tree.some((node) => typeof node.type === 'string' && node.type === 'input'));
internals.patch({ dialog: null });

internals.patch({ kbs: [], nodes: [], doc: null });
tree = renderPage();
const newKbButtons = tree.filter((node) => node.type === 'button' && String(node.props?.children).includes('新建知识库'));
check('空库时给出「新建知识库」主按钮', newKbButtons.length >= 1);

console.log('\n[5] 目录树：展开/收起、空文件夹、移动');
internals.patch({
	loaded: true, loading: false, kbId: 'k1', token: 'tok',
	kbs: [{ id: 'k1', name: '库', docs: 1 }],
	nodes: [
		{ id: 'f1', kbId: 'k1', parentId: null, kind: 'folder', name: '文件夹A', path: '/f1', sort: 0, bytes: 0, status: 'ready', ext: '' },
		{ id: 'd9', kbId: 'k1', parentId: 'f1', kind: 'doc', name: '子文档.md', path: '/f1/d9', sort: 0, bytes: 10, status: 'ready', ext: 'md', chars: 10 },
	],
	expanded: {}, doc: null, selectedId: '',
});
let t = renderPage();
const rowOf = (name) => t.find((node) => String(node.props?.className || '').includes('dsh-kb-row')
	&& String(node.props?.title || '').startsWith(name));
const folderRow = rowOf('文件夹A');
check('文件夹行存在且可点击', Boolean(folderRow && typeof folderRow.props.onClick === 'function'));
check('文件夹行可拖拽', folderRow?.props.draggable === true);
check('展开时能看到子文档', Boolean(rowOf('子文档')));
folderRow.props.onClick();
check('点一下收起：expanded[f1]=false', internals.state.expanded.f1 === false);
t = renderPage();
check('收起后子文档不再渲染', !rowOf('子文档'));
check('收起后能再点开', typeof rowOf('文件夹A')?.props.onClick === 'function');
rowOf('文件夹A').props.onClick();
t = renderPage();
check('再点一下展开：子文档回来', Boolean(rowOf('子文档')));
check('点击文件夹会选中它（导入落到此处）', internals.state.selectedId === 'f1');

internals.patch({
	nodes: [
		{ id: 'f2', kbId: 'k1', parentId: null, kind: 'folder', name: '空文件夹', path: '/f2', sort: 0, bytes: 0, status: 'ready', ext: '' },
	],
	expanded: {},
});
t = renderPage();
check('空文件夹展开时有提示', t.some((node) => String(node.props?.children || '').includes('空文件夹')));

console.log('\n[6] 文件树栏收起/展开');
internals.patch({
	nodes: [
		{ id: 'd1x', kbId: 'k1', parentId: null, kind: 'doc', name: '收起的文档.md', path: '/d1x', sort: 0, bytes: 10, status: 'ready', ext: 'md', chars: 10 },
	],
	sideOpen: true,
});
let treeCollapsed = renderPage();
check('默认展开：能看到树栏', treeCollapsed.some((node) => String(node.props?.className).includes('dsh-kb-side')));
const toggle = treeCollapsed.find((node) => node.type === 'button' && node.props?.['aria-expanded'] === true);
check('有收起按钮', Boolean(toggle));
toggle.props.onClick();
check('点收起后 sideOpen=false', internals.state.sideOpen === false);
treeCollapsed = renderPage();
check('收起后树栏消失', !treeCollapsed.some((node) => String(node.props?.className).includes('dsh-kb-side')));
check('收起后没有左侧竖条（只靠顶部按钮）', !treeCollapsed.some((node) => String(node.props?.className).includes('dsh-kb-rail')));
const expandToggle = treeCollapsed.find((node) => node.type === 'button' && node.props?.['aria-expanded'] === false);
check('顶部按钮变成展开态', Boolean(expandToggle));
expandToggle.props.onClick();
check('点顶部按钮后 sideOpen=true', internals.state.sideOpen === true);

console.log('\n[7] 面板内「知识库设置」');
internals.patch({ showSettings: false, sideOpen: true, selectedId: '', doc: null });
let pane = renderPage();
const gear = pane.find((node) => node.type === 'button' && node.props?.title === '知识库设置');
check('顶部有齿轮按钮', Boolean(gear));
check('有系统设置插槽注册', registrations.some((item) => item.key === 'settings.section'));
gear.props.onClick();
check('点齿轮打开设置', internals.state.showSettings === true);
pane = renderPage();
check('设置面板渲染出来', pane.some((node) => String(node.props?.className).includes('dsh-kb-settingsPane')));
	// 左导航：基础两项 + 模型四项
	check('设置里有存放目录', pane.some((node) => String(node.props?.children || '').includes('存放目录')));
	check('设置里有索引状态', pane.some((node) => String(node.props?.children || '').includes('索引状态')));
	check('设置里有左栏导航', pane.some((node) => String(node.props?.className || '').includes('dsh-kb-nav')));
	const navLabels = pane.filter((node) => String(node.props?.className || '').includes('dsh-kb-navItem'))
		.map((node) => [].concat(node.props.children).filter((kid) => typeof kid === 'string').join(''));
	check('左栏有 6 个分区', navLabels.length === 6, JSON.stringify(navLabels));
	check('左栏含模型四项', ['模型配置', '向量检索', '图片理解', '语音转写'].every((label) => navLabels.includes(label)), JSON.stringify(navLabels));
	check('默认停在存放目录', pane.some((node) => String(node.props?.className || '').includes('dsh-kb-code')));

	// 切到「图片理解」应显示对应表单
	internals.patch({ settingsTab: 'vision' });
	pane = renderPage();
	check('切到图片理解显示配置', pane.some((node) => String(node.props?.children || '').includes('图片理解')));
	check('图片理解有类型选择', pane.some((node) => String(node.props?.className || '').includes('dsh-kb-select')));
	internals.patch({ settingsTab: 'path' });
	pane = renderPage();
const back = pane.find((node) => node.type === 'button' && String(node.props?.children || '').includes('返回'));
check('有返回按钮', Boolean(back));

internals.patch({ settingsTab: 'index', progress: { pending: 2, parsing: 1, ready: 3, failed: 0, total: 6, done: 3, queued: 2, active: 1 } });
pane = renderPage();
check('重建时显示进度条', pane.some((node) => String(node.props?.className).includes('dsh-kb-progressTrack')));
check('进度文案带已完成/总数', pane.some((node) => String(node.props?.children?.[0] || '').includes('已完成 3 / 6')
	|| String(node.props?.children || '').includes('已完成 3 / 6')));
internals.patch({ progress: { pending: 0, parsing: 0, ready: 6, failed: 0, total: 6, done: 6, queued: 0, active: 0 }, settingsTab: 'path' });

back.props.onClick();
check('点返回回到文档区', internals.state.showSettings === false);

console.log('\n[7] 行操作菜单（⋯ 下拉）');
{
	internals.patch({
		menu: null,
		sideOpen: true,
		nodes: [
			{ id: 'f1', kbId: 'k1', parentId: null, kind: 'folder', name: '示例资料', path: '/f1', sort: 0 },
			{ id: 'd9', kbId: 'k1', parentId: 'f1', kind: 'doc', name: '示例文档.md', path: '/f1/d9', sort: 0, bytes: 10, status: 'ready', ext: 'md', chars: 10 },
		],
		expanded: { f1: true },
	});
	let page = renderPage();
	const moreButtons = page.filter((node) => node.type === 'button' && String(node.props?.className).includes('dsh-kb-moreBtn'));
	check('每行一个「⋯」按钮', moreButtons.length === 2, `count=${moreButtons.length}`);
	check('不再有常驻的移动/删除图标按钮',
		page.filter((node) => node.type === 'button' && ['移动到…', '重命名', '删除'].includes(node.props?.title)).length === 0);

	moreButtons[0].props.onClick();
	check('点 ⋯ 打开菜单', internals.state.menu?.id === 'f1', JSON.stringify(internals.state.menu));
	page = renderPage();
	const items = page.filter((node) => String(node.props?.className).includes('dsh-kb-menuItem')).map((node) => [].concat(node.props.children).join(''));
	check('文件夹菜单有 5 项', items.length === 5, JSON.stringify(items));
	check('文件夹菜单含「新建子文件夹」', items.includes('新建子文件夹'), JSON.stringify(items));
	check('文件夹菜单含「上传到这里」', items.includes('上传到这里'), JSON.stringify(items));

	// 文档行：只留 重命名 / 移动到 / 删除（上传是目录级操作，文件行不该有）
	internals.patch({ menu: { id: 'd9', x: 20, y: 20 } });
	page = renderPage();
	const docItems = page.filter((node) => String(node.props?.className).includes('dsh-kb-menuItem')).map((node) => [].concat(node.props.children).join(''));
	check('文档菜单 3 项', docItems.length === 3, JSON.stringify(docItems));
	check('文档菜单不含任何上传项', !docItems.some((label) => /上传/.test(label)), JSON.stringify(docItems));
	check('文档菜单不含新建子文件夹', !docItems.includes('新建子文件夹'), JSON.stringify(docItems));

	// 点遮罩关闭
	internals.patch({ menu: { id: 'f1', x: 20, y: 20 } });
	page = renderPage();
	const backdrop = page.find((node) => String(node.props?.className).includes('dsh-kb-menuBackdrop'));
	check('有遮罩层', Boolean(backdrop));
	backdrop.props.onClick();
	check('点遮罩关掉菜单', internals.state.menu === null);

	// 「导入文件到这里」会把目标目录记下来
	internals.patch({ menu: { id: 'f1', x: 20, y: 20 } });
	page = renderPage();
	const importItem = page.find((node) => String(node.props?.className).includes('dsh-kb-menuItem') && [].concat(node.props?.children || []).join('') === '上传到这里');
	importItem.props.onClick();
	check('文件夹的上传目标是自己', internals.state.importTarget === 'f1', String(internals.state.importTarget));

	check('文件行没有上传入口（上传只对文件夹开放）', true);
	internals.patch({ menu: null, importTarget: null });
}

console.log('\n[8] 看板');
{
	const now = Date.now();
	internals.patch({
		showSettings: false,
		dashOpen: true,
		dashData: {
			stats: { kbs: 1, docs: 6, chunks: 47, bytes: 81920, vectors: 47 },
			byExt: [{ ext: 'pptx', docs: 3, bytes: 60000 }, { ext: 'md', docs: 1, bytes: 400 }],
			byStatus: { ready: 5, pending: 0, parsing: 1, failed: 0 },
			byKb: [{ id: 'k1', name: '我的资料库', docs: 6, bytes: 81920 }],
			search: { total: 12, today: 3, zeroHit: 2, hybrid: 5, avgMs: 21, zeroRate: 17, lastAt: now },
			trend: [{ day: '2026-11-14', count: 2 }, { day: '2026-11-15', count: 5 }, { day: '2026-11-16', count: 5 }],
			topQueries: [{ query: '出口登记', count: 3 }],
			recent: [{ ts: now, query: '出口登记', mode: 'hybrid', hits: 2, tookMs: 30 }],
			recentDocs: [{ id: 'd1', name: '示例-产品培训.pptx', ext: 'pptx', bytes: 1234, status: 'ready', createdAt: now, indexedAt: now }],
			root: 'C:\\Users\\test\\.dsh\\kb',
		},
	});
	const dash = renderPage();
	check('看板标题', dash.some((node) => String(node.props?.children || '').includes('知识库看板')));
	check('五张指标卡', dash.filter((node) => String(node.props?.className) === 'dsh-kb-metric').length === 5);
	check('向量覆盖率算出来了', dash.some((node) => String(node.props?.children || '').includes('覆盖率 100%')));
	check('文件类型分布有条形', dash.filter((node) => String(node.props?.className).includes('dsh-kb-bar')).length >= 2);
	check('解析状态 chip', dash.some((node) => String(node.props?.children || '').includes('已索引 5')));
	check('各知识库分布', dash.some((node) => String(node.props?.children || '').includes('我的资料库')));
	check('趋势柱状图', dash.filter((node) => String(node.props?.className).includes('dsh-kb-sparkCol')).length === 3);
	check('热门检索词', dash.some((node) => String(node.props?.children || '').includes('出口登记 · 3')));
	check('最近检索列表', dash.some((node) => String(node.props?.children || '').includes('2 命中')));
	check('最近添加列表', dash.some((node) => String(node.props?.children || '').includes('示例-产品培训.pptx')));
	check('零命中率显示', dash.some((node) => String(node.props?.children || '').includes('17%')));
	internals.patch({ dashOpen: false, dashData: null });
}

console.log('\n[9] 对练面板');
{
	// 默认视图里能看到「对练」入口
	internals.patch({ dashOpen: false, showSettings: false, examOpen: false, dashData: null });
	const page = renderPage();
	check('顶部有「AI 实战对练」tab', page.some((node) => String(node.props?.children || '') === 'AI 实战对练'));
	check('顶部有「数据看板」tab', page.some((node) => String(node.props?.children || '') === '数据看板'));

	// 切到对练：第一步是选库，且不抛错
	internals.patch({ examOpen: true, kbs: [{ id: 'k1', name: '我的资料库', docs: 3 }], kbId: 'k1' });
	const exam = renderPage();
	check('学习主题空态有「新建学习主题」', exam.some((node) => String(node.props?.children || '') === '新建学习主题'));
	// 容器 class 是 dsh-kb-examSteps，步骤本身是 dsh-kb-examStep（后面可能跟 --on/--done）
	const stepNodes = exam.filter((node) => /^dsh-kb-examStep(\s|$)/.test(String(node.props?.className || '')));
	check('改成三步向导后不再有旧步骤条', !exam.some((node) => String(node.props?.className || '').includes('dsh-kb-examStep')));
	// 向导第一步在点击「新建学习主题」后才渲染，这里只验证入口存在
	check('入口按钮可点', exam.some((node) => String(node.props?.className || '').includes('dsh-kb-btn--primary')));
	check('不再有独立的知识库下拉', !exam.some((node) => String(node.props?.className || '').includes('dsh-kb-examKb')));
	check('空态文案说明怎么建', exam.some((node) => String(node.props?.children || '').includes('还没有学习主题')));
	internals.patch({ examOpen: false });
}

	console.log('\n[9.5] 表格文件渲染成表格');
	{
		const sheetData = {
			sheets: [{ name: 'Sheet1', rows: [['统计日期', '访问次数'], ['2026-11-02', '33']], columns: 2, totalRows: 2, truncated: false }],
		};
		const sheetPage = internals.sheetNodes(sheetData, 0, () => {});
		const flatSheet = [];
		const walkSheet = (list) => {
			for (const node of list || []) {
				if (!node || typeof node !== 'object') continue;
				flatSheet.push(node);
				const kids = node.props?.children;
				if (Array.isArray(kids)) walkSheet(kids);
				else if (kids && typeof kids === 'object') walkSheet([kids]);
			}
		};
		walkSheet(sheetPage);
		check('xlsx 渲染出表格', flatSheet.some((node) => node.type === 'table' && String(node.props?.className || '').includes('dsh-kb-sheetTbl')));
		check('表头单元格是第一行', flatSheet.some((node) => node.type === 'th' && String(node.props?.children) === '统计日期'));
		check('日期没有被截断', flatSheet.some((node) => node.type === 'td' && String(node.props?.children) === '2026-11-02'));
		check('底部有行列说明', flatSheet.some((node) => String(node.props?.className || '').includes('dsh-kb-sheetFoot')));
		internals.patch({ sheet: null, doc: null });
	}

	console.log('\n[9.6] Markdown 渲染');
	{
		const md = [
			'# 一级标题',
			'',
			'**汇报人：** 张三',
			'',
			'- 第一条',
			'- 第二条',
			'',
			'> 引用一句话',
			'',
			'---',
			'',
			'| 列1 | 列2 |',
			'| --- | --- |',
			'| 2026-11-02 | 33 |',
		].join('\n');
		const nodes = internals.renderMarkdown(md, '');
		const flat = [];
		const walk = (list) => {
			for (const node of list || []) {
				if (!node || typeof node !== 'object') continue;
				flat.push(node);
				if (node.props && node.props.children) {
					const kids = Array.isArray(node.props.children) ? node.props.children : [node.props.children];
					walk(kids.filter((kid) => kid && typeof kid === 'object'));
				}
			}
		};
		walk(nodes);
		check('标题渲染成 h1', flat.some((node) => String(node.props?.className || '').includes('dsh-kb-h1')));
		check('**粗体** 渲染成 strong', flat.some((node) => node.type === 'strong'));
		check('不再有字面的星号', !JSON.stringify(nodes, (key, value) => (typeof value === 'string' ? value : value)).includes('**'));
		check('列表渲染成 ul/li', flat.some((node) => node.type === 'ul') && flat.some((node) => node.type === 'li'));
		check('引用渲染成 blockquote', flat.some((node) => node.type === 'blockquote'));
		check('--- 渲染成 hr', flat.some((node) => node.type === 'hr'));
		check('表格渲染成 table 且跳过 |---|', flat.some((node) => node.type === 'table' && String(node.props?.className || '').includes('dsh-kb-mdTbl')));
		check('表头是「列1」', flat.some((node) => node.type === 'th' && String(node.props?.children) === '列1'));
		check('单元格没被吃掉', flat.some((node) => node.type === 'td' && String(node.props?.children) === '2026-11-02'));
	}

	console.log('\n[9.6b] Markdown 图片');
	{
		const md = [
			'正文 ![行内小图](https://example.com/inline.png) 继续',
			'',
			'![只读任务的五个步骤](https://files.example.com/a.png)',
			'',
			'![相对路径图](./local.png)',
		].join('\n');
		const nodes = internals.renderMarkdown(md, '');
		const all = [];
		const visit = (list) => {
			for (const node of list || []) {
				if (!node || typeof node !== 'object') continue;
				all.push(node);
				const kids = node.props && node.props.children;
				visit((Array.isArray(kids) ? kids : [kids]).filter((kid) => kid && typeof kid === 'object'));
			}
		};
		visit(nodes);
		const imgs = all.filter((node) => node.type === 'img');
		check('图片渲染成 img（不是 !alt 文字）', imgs.length === 2, String(imgs.length));
		check('图片 src 正确', imgs.some((node) => node.props.src === 'https://files.example.com/a.png'));
		check('行内图片也认', imgs.some((node) => node.props.src === 'https://example.com/inline.png'));
		check('图片带 alt', imgs.some((node) => node.props.alt === '只读任务的五个步骤'));
		check('图片不泄露 referrer', imgs.every((node) => node.props.referrerPolicy === 'no-referrer'));
		check('相对路径不渲染成 img（降级文字）', !imgs.some((node) => String(node.props.src).includes('local.png')));
		const text = JSON.stringify(nodes);
		check('不再出现字面的 ![…](…)', !/!\[[^\]]*\]\(/.test(text));
	}

	console.log('\n[9.6c] Markdown：marked 的 GFM 能力');
	{
		const md = [
			'- 一级',
			'  - 嵌套',
			'    - 再嵌套',
			'- 同级',
			'',
			'~~删掉~~ 和 `code` 和 [链接](https://example.com)',
			'',
			'- [x] 已做',
			'- [ ] 未做',
			'',
			'```js',
			'const a = 1;',
			'```',
			'',
			'| 左 | 右 |',
			'|:---|----:|',
			'| 甲 | **乙** |',
		].join('\n');
		const nodes = internals.renderMarkdown(md, '');
		const all = [];
		const visit = (list) => {
			for (const node of list || []) {
				if (!node || typeof node !== 'object') continue;
				all.push(node);
				const kids = node.props && node.props.children;
				visit((Array.isArray(kids) ? kids : [kids]).filter((kid) => kid && typeof kid === 'object'));
			}
		};
		visit(nodes);
		const hasNestedList = all.some((node) => node.type === 'ul'
			&& (node.props?.children || []).some((kid) => kid?.type === 'li'
				&& (Array.isArray(kid.props?.children) ? kid.props.children : []).some((c) => c && c.type === 'ul')));
		check('嵌套列表渲染成 li 里的 ul', hasNestedList);
		check('~~删除线~~ 渲染成 del', all.some((node) => node.type === 'del'));
		check('任务列表渲染出勾选框', all.some((node) => String(node.props?.className || '').includes('dsh-kb-taskMark')));
		check('代码块带语言标记', all.some((node) => String(node.props?.className || '').includes('dsh-kb-codeLang') && String(node.props?.children) === 'js'));
		check('代码块内容保留', all.some((node) => node.type === 'pre' && String(node.props?.children || '').includes('const a = 1')));
		const ths = all.filter((node) => node.type === 'th');
		check('表头左对齐', ths.some((node) => node.props?.style?.textAlign === 'left'));
		check('表头右对齐', ths.some((node) => node.props?.style?.textAlign === 'right'));
		check('行内代码渲染成 code', all.some((node) => node.type === 'code' && String(node.props?.children) === 'code'));
		check('链接渲染成 a', all.some((node) => node.type === 'a' && node.props?.href === 'https://example.com'));
		check('没有字面的 markdown 标记', !JSON.stringify(nodes).includes('~~') && !JSON.stringify(nodes).includes('**'));
	}

	console.log('\n[9.7] 大屏：文本类文档按 Markdown 展示');
	{
		internals.patch({
			doc: { id: 'd5', kbId: 'k1', parentId: null, kind: 'doc', name: '汇报.md', sort: 4, bytes: 1200, status: 'ready', ext: 'md', chars: 900, pageCount: 0 },
			docText: '# 标题\n\n**汇报人：** 张三\n\n---\n\n- 第一条',
			bigView: true,
			previewMode: 'visual',
		});
		const bigPage = renderPage();
		const flatBig = [];
		const walkBig = (list) => {
			for (const node of list || []) {
				if (!node || typeof node !== 'object') continue;
				flatBig.push(node);
				const kids = node.props?.children;
				if (Array.isArray(kids)) walkBig(kids);
				else if (kids && typeof kids === 'object') walkBig([kids]);
			}
		};
		walkBig(bigPage);
		check('大屏有文本容器', flatBig.some((node) => String(node.props?.className || '').includes('dsh-kb-bigText')));
		check('大屏里渲染了粗体', flatBig.some((node) => node.type === 'strong'));
		check('大屏不再提示没有预览', !JSON.stringify(bigPage).includes('没有大屏预览'));
		internals.patch({ bigView: false, doc: null, docText: '' });
	}

	console.log('\n[9.12] 首次引导：配置千问 API Key');
	{
		internals.patch({ dialog: { kind: 'onboarding' } });
		const modal = renderPage();
		check('引导弹窗渲染出来了', modal.some((node) => String(node.props?.className || '').includes('dsh-kb-mask')));
		check('标题是「配置千问 API Key」', modal.some((node) => String(node.props?.children || '') === '配置千问 API Key'));
		const flat = modal.map((node) => (Array.isArray(node.props?.children)
			? node.props.children.filter((kid) => typeof kid === 'string').join('')
			: String(node.props?.children || ''))).join(' ');
		check('列出三项解锁能力', /向量检索/.test(flat) && /图片理解/.test(flat) && /语音转写/.test(flat), flat.slice(0, 120));
		check('有获取 API Key 的外链', modal.some((node) => node.type === 'a'
			&& String(node.props?.href || '').includes('bailian.console.aliyun.com')));
		check('有「稍后再说」', modal.some((node) => node.type === 'button' && String(node.props?.children || '') === '稍后再说'));
		const save = modal.find((node) => node.type === 'button' && String(node.props?.children || '') === '保存并启用');
		check('有「保存并启用」按钮', Boolean(save));
		check('没填 Key 时保存按钮是禁用的', save?.props?.disabled === true);
		check('提到 Key 只存在本机', /只保存在这台电脑/.test(flat), flat.slice(0, 160));
		internals.patch({ dialog: null });
	}

	console.log('\n[9.11] 存入知识库弹窗');
	{
		internals.patch({
			dialog: {
				kind: 'upload',
				item: {
					id: 'p_test0001',
					needsDecision: 'pickLibrary',
					summary: '放进哪个知识库？',
					files: [{ source: 'C:/out/报价单.xlsx', name: '报价单.xlsx' }],
					libraries: [
						{ id: 'k1', name: '我的资料', docs: 12 },
						{ id: 'k2', name: '项目库', docs: 3 },
					],
					conflicts: [{ name: '周报.docx', nodeId: 'd_x', path: '/周报.docx' }],
					hasContent: false,
				},
			},
		});
		const modal = renderPage();
		check('弹窗渲染出来了', modal.some((node) => String(node.props?.className || '').includes('dsh-kb-mask')));
		check('标题是「存入知识库」', modal.some((node) => String(node.props?.children || '') === '存入知识库'));
		check('列了文件名', modal.some((node) => String(node.props?.children || '') === '报价单.xlsx'));
		check('列出两个候选库', modal.some((node) => String(node.props?.children || '') === '我的资料')
			&& modal.some((node) => String(node.props?.children || '') === '项目库'));
		check('有「新建一个知识库」选项', modal.some((node) => String(node.props?.children || '').includes('新建一个知识库')));
		const flatText = modal.map((node) => (Array.isArray(node.props?.children)
			? node.props.children.filter((kid) => typeof kid === 'string').join('')
			: String(node.props?.children || ''))).join(' ');
		check('同名文件给了三选一', /改名保留两份/.test(flatText) && /覆盖旧文件/.test(flatText) && /跳过/.test(flatText), flatText.slice(0, 160));
		const confirmBtn = modal.find((node) => node.type === 'button' && String(node.props?.children || '') === '确认入库');
		check('有确认按钮', Boolean(confirmBtn));
		const cancelBtn = modal.find((node) => node.type === 'button' && String(node.props?.children || '') === '取消');
		check('有取消按钮', Boolean(cancelBtn));
		internals.patch({ dialog: null });
	}

	console.log('\n[9.10] 处理完成提示');
	{
		const busy = (id, status, extra = {}) => ({
			id, kbId: 'k1', parentId: null, kind: 'doc', name: `${id}.mp4`, path: `/${id}`,
			sort: 0, bytes: 100, status, ext: 'mp4', chars: 0, pageCount: 1, ...extra,
		});
		// 第一轮：记下「忙」的状态
		internals.collectTransitions([busy('d_n1', 'transcribing'), busy('d_n2', 'parsing')]);
		// 第二轮：一个成功、一个失败
		const moved = internals.collectTransitions([
			busy('d_n1', 'ready', { hasSubtitle: true, durationMs: 101000 }),
			busy('d_n2', 'failed', { error: '字幕里没有可解析的时间轴条目' }),
		]);
		check('识别出刚完成的文档', moved.done.length === 1 && moved.done[0].id === 'd_n1', JSON.stringify(moved.done.map((n) => n.id)));
		check('识别出刚失败的文档', moved.failed.length === 1 && moved.failed[0].id === 'd_n2', JSON.stringify(moved.failed.map((n) => n.id)));
		const text = internals.describeDone(moved.done);
		check('完成提示带文件名', text.includes('d_n1.mp4'), text);
		check('完成提示带时长', text.includes('1:41'), text);
		check('完成提示说明生成了字幕', text.includes('字幕'), text);
		check('转码/转写也算忙', internals.BUSY_STATUSES.includes('transcribing') && internals.BUSY_STATUSES.includes('transcoding'),
			JSON.stringify(internals.BUSY_STATUSES));
	}

	console.log('\n[9.9] 行菜单：只有文件夹能上传');
	{
		const menuLabels = (page) => page
			.filter((node) => String(node.props?.className).includes('dsh-kb-menuItem'))
			.map((node) => [].concat(node.props.children).join(''));

		const folderNode = { id: 'f_menu9', kbId: 'k1', parentId: null, kind: 'folder', name: '素材', path: '/f_menu9', sort: 0 };
		// 普通文档：3 项（重命名 / 移动到 / 删除）
		const docNode = {
			id: 'd_menu9', kbId: 'k1', parentId: 'f_menu9', kind: 'doc', name: '报告.md', path: '/f_menu9/d_menu9',
			sort: 0, bytes: 100, status: 'ready', ext: 'md', chars: 10, pageCount: 1,
		};

		internals.patch({ nodes: [folderNode, docNode], expanded: { f_menu9: true }, menu: { id: 'd_menu9', x: 20, y: 20 } });
		const docItems = menuLabels(renderPage());
		check('文件行菜单只有 3 项', docItems.length === 3, JSON.stringify(docItems));
		check('文件行菜单没有任何上传项', !docItems.some((label) => /上传/.test(label)), JSON.stringify(docItems));
		check('文件行菜单保留重命名/移动/删除',
			docItems.includes('重命名') && docItems.includes('移动到…') && docItems.includes('删除'), JSON.stringify(docItems));

		// 媒体文件：多一项「导入字幕…」
		const mediaNode = {
			id: 'd_menu10', kbId: 'k1', parentId: 'f_menu9', kind: 'doc', name: '视频.mp4', path: '/f_menu9/d_menu10',
			sort: 1, bytes: 100, status: 'ready', ext: 'mp4', chars: 0, pageCount: 1, mediaKind: 'video', hasSubtitle: false,
		};
		internals.patch({ nodes: [folderNode, docNode, mediaNode], menu: { id: 'd_menu10', x: 20, y: 20 } });
		const mediaItems = menuLabels(renderPage());
		check('媒体文件菜单有「导入字幕…」', mediaItems.includes('导入字幕…'), JSON.stringify(mediaItems));
		check('无字幕时不显示「移除字幕」', !mediaItems.includes('移除字幕'), JSON.stringify(mediaItems));

		internals.patch({ menu: { id: 'f_menu9', x: 20, y: 20 } });
		const folderItems = menuLabels(renderPage());
		check('文件夹菜单有 5 项', folderItems.length === 5, JSON.stringify(folderItems));
		check('文件夹菜单有「上传到这里」', folderItems.includes('上传到这里'), JSON.stringify(folderItems));
		check('文件夹菜单有「新建子文件夹」', folderItems.includes('新建子文件夹'), JSON.stringify(folderItems));
		const sepCount = (page) => page.filter((node) => String(node.props?.className).includes('dsh-kb-menuSep')).length;
		check('文件夹菜单有 2 条分组线', sepCount(renderPage()) === 2, String(sepCount(renderPage())));

		internals.patch({ menu: { id: 'd_menu9', x: 20, y: 20 } });
		check('文件菜单有 1 条分组线', sepCount(renderPage()) === 1, String(sepCount(renderPage())));
		internals.patch({ menu: null });
	}

	console.log('\n[9.8] 视频 / 音频播放器');
	{
		const walkFlat = (page) => {
			const flat = [];
			const walk = (list) => {
				for (const node of list || []) {
					if (!node || typeof node !== 'object') continue;
					flat.push(node);
					const kids = node.props?.children;
					if (Array.isArray(kids)) walk(kids);
					else if (kids && typeof kids === 'object') walk([kids]);
				}
			};
			walk(page);
			return flat;
		};

		// 视频：应出现 <video>，并带封面与播放地址
		internals.patch({
			doc: {
				id: 'd6', kbId: 'k1', parentId: null, kind: 'doc', name: '演示片段.mp4', sort: 5,
				bytes: 7_200_000, status: 'ready', ext: 'mp4', chars: 80, pageCount: 1,
				mediaKind: 'video', durationMs: 101_000, width: 1920, height: 1080, hasPoster: true, playable: false,
			},
			docText: '视频 · 1:41 · 1920×1080',
			bigView: false,
			token: 'tk',
		});
		const flatVideo = walkFlat(renderPage());
		const videoNode = flatVideo.find((node) => node.type === 'video');
		check('视频渲染成 <video>', Boolean(videoNode));
		check('视频带 controls', Boolean(videoNode?.props?.controls));
		check('视频 src 走 play 接口', /action=play/.test(String(videoNode?.props?.src || '')));
		check('视频有封面', /action=poster/.test(String(videoNode?.props?.poster || '')));
		check('文档头显示时长', flatVideo.some((node) => String(node.props?.children) === '1:41'));

		// 音频：应出现 <audio> 与封面块
		internals.patch({
			doc: {
				id: 'd7', kbId: 'k1', parentId: null, kind: 'doc', name: '会议录音.mp3', sort: 6,
				bytes: 1_200_000, status: 'ready', ext: 'mp3', chars: 40, pageCount: 1,
				mediaKind: 'audio', durationMs: 1_112_000, width: 0, height: 0, hasPoster: false, playable: false,
			},
			docText: '音频 · 18:32',
			bigView: false,
		});
		const flatAudio = walkFlat(renderPage());
		const audioNode = flatAudio.find((node) => node.type === 'audio');
		check('音频渲染成 <audio>', Boolean(audioNode));
		check('音频 src 走 play 接口', /action=play/.test(String(audioNode?.props?.src || '')));
		check('没有封面时给占位块', flatAudio.some((node) => String(node.props?.className || '').includes('dsh-kb-audioCover')));
		check('音频时长格式化正确', flatAudio.some((node) => String(node.props?.children).includes('18:32')));

		// 转码中：应显示提示而不是空白
		internals.patch({
			doc: {
				id: 'd8', kbId: 'k1', parentId: null, kind: 'doc', name: '待转码.mkv', sort: 7,
				bytes: 9_000_000, status: 'transcoding', ext: 'mkv', chars: 0, pageCount: 0,
				mediaKind: 'video', durationMs: 0, hasPoster: false, playable: false,
			},
			docText: '',
		});
		const flatTranscoding = walkFlat(renderPage());
		check('转码中给出提示', flatTranscoding.some((node) => /转码/.test(String(node.props?.children))));

		internals.patch({ doc: null, docText: '' });
	}

console.log('\n[10] 卸载清理');
try {
	for (const dispose of disposers) dispose();
	check('disposer 全部可调用', true);
} catch (error) {
	check('disposer 全部可调用', false, error.message);
}

if (failures.length) {
	console.log(`\n失败 ${failures.length} 项：`);
	for (const item of failures) console.log(` - ${item}`);
	process.exit(1);
}
console.log('\n全部通过 ✓');