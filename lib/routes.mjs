// ============================================================================
// Host HTTP 路由（浏览器端只用这一条通道）
//
// 约定：
//   · 所有接口都要求自定义头 x-kb-client: 1（跨站简单请求过不了预检，防 CSRF）
//   · 带 Origin 的请求必须同源
//   · 落盘文件名永远是 <docId>.<ext>，用户文件名只存数据库
// ============================================================================
import fs from 'node:fs';
import path from 'node:path';
import { createWriteStream } from 'node:fs';
import { pipeline as streamPipeline } from 'node:stream/promises';
import { createHash } from 'node:crypto';
import {
	API_BASE, extOf, filenameFromHeader, guard, newId, nowMs, readBody, sanitizeName,
	sendBytes, sendJson, sendText, clampInt,
} from './util.mjs';
import { MIME_BY_EXT, SUPPORTED_EXTENSIONS, isIndexable, mediaKindOf } from './extract.mjs';
import { IMAGE_EXTENSIONS } from './preview.mjs';
import { gridOf } from './extract.mjs';
import { isVisionExtension, createVisionClient, VISION_PRESETS, presetOf } from './vision.mjs';
import { createEmbedder } from './index.mjs';
import { createExamRoutes } from './exam/routes.mjs';
import { testAsr } from './asr.mjs';

function fail(res, status, error) {
	return sendJson(res, status, { ok: false, error });
}

function safeOrigin(webServer) {
	try {
		return webServer?.getOrigin?.() ?? '';
	} catch {
		return '';
	}
}

export function createRoutes({ store, index, pipeline, embedder, vision, settings, config, logger, webServer, token, previewer, exam, media, chunked, asr, uploader, pending }) {
	const origin = safeOrigin(webServer);
	const maxFileBytes = Number(config?.maxFileBytes) || 64 * 1024 * 1024;
	const maxVideoBytes = Number(config?.maxVideoBytes) || 1024 * 1024 * 1024;
	const maxAudioBytes = Number(config?.maxAudioBytes) || 300 * 1024 * 1024;
	/** 按扩展名给出该文件的上限。 */
	const limitFor = (ext) => {
		const kind = mediaKindOf(ext);
		if (kind === 'video') return maxVideoBytes;
		if (kind === 'audio') return maxAudioBytes;
		return maxFileBytes;
	};

	const capabilities = () => ({
		embedding: embedder?.describe?.() ?? { configured: false, enabled: false, model: '' },
		vision: vision?.describe?.() ?? { configured: false, enabled: false, model: '' },
		officePreview: previewer?.available?.() ?? false,
		media: media?.describe?.() ?? { available: false, ffmpeg: '', ffprobe: '' },
		asr: asr?.describe?.() ?? { enabled: false, usable: false, model: '' },
		maxFileBytes,
		maxVideoBytes,
		maxAudioBytes,
		chunkSize: chunked?.chunkSize ?? 0,
		formats: [...SUPPORTED_EXTENSIONS],
	});

	/**
	 * 把一个文件直接写给浏览器。
	 * 支持 Range（206）：<video>/<audio> 要能拖动进度，必须给分段响应。
	 */
	function serveFile(res, filePath, type, { download = false, name = '', cache = 'private, max-age=60', req } = {}) {
		let stat;
		try {
			stat = fs.statSync(filePath);
		} catch {
			return fail(res, 404, '文件不见了');
		}
		const baseHeaders = {
			'content-type': type,
			'cache-control': cache,
			'accept-ranges': 'bytes',
			'content-disposition': download
				? `attachment; filename*=UTF-8''${encodeURIComponent(name || 'file')}`
				: 'inline',
		};
		const range = typeof req?.headers?.range === 'string' ? req.headers.range : '';
		const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
		if (match && stat.size > 0) {
			let start = match[1] === '' ? null : Number(match[1]);
			let end = match[2] === '' ? null : Number(match[2]);
			if (start === null && end === null) {
				res.writeHead(416, { 'content-range': `bytes */${stat.size}` });
				res.end();
				return undefined;
			}
			if (start === null) {
				start = Math.max(0, stat.size - Number(end));
				end = stat.size - 1;
			} else if (end === null || end >= stat.size) {
				end = stat.size - 1;
			}
			if (start > end || start >= stat.size) {
				res.writeHead(416, { 'content-range': `bytes */${stat.size}` });
				res.end();
				return undefined;
			}
			res.writeHead(206, {
				...baseHeaders,
				'content-range': `bytes ${start}-${end}/${stat.size}`,
				'content-length': end - start + 1,
			});
			if (req.method === 'HEAD') {
				res.end();
				return undefined;
			}
			fs.createReadStream(filePath, { start, end }).pipe(res);
			return undefined;
		}
		res.writeHead(200, { ...baseHeaders, 'content-length': stat.size });
		if (req?.method === 'HEAD') {
			res.end();
			return undefined;
		}
		fs.createReadStream(filePath).pipe(res);
		return undefined;
	}

	/** 全库解析进度（重建索引时界面靠它显示进度条）。 */
	function progressOf() {
		const rows = store.raw.q(`SELECT status, COUNT(*) AS n FROM nodes WHERE kind = 'doc' GROUP BY status`).all();
		const counts = { pending: 0, parsing: 0, ready: 0, failed: 0 };
		for (const row of rows) {
			if (row.status in counts) counts[row.status] = Number(row.n);
			else counts.pending += Number(row.n);
		}
		const total = counts.pending + counts.parsing + counts.ready + counts.failed;
		const info = pipeline?.pendingInfo?.() ?? { queued: 0, active: 0, concurrency: 1 };
		return { ...counts, total, done: counts.ready + counts.failed, queued: info.queued, active: info.active };
	}

	/** 首次打开知识库时要不要弹「配置千问 API Key」：一个 Key 都没有、且用户没处理过时才弹。 */
	function onboardingView() {
		try {
			if (!settings || typeof settings.onboarding !== 'function') return { showQwenKeyPrompt: false, state: '' };
			const saved = settings.onboarding() || {};
			if (saved.qwenKeyPrompt) return { showQwenKeyPrompt: false, state: saved.qwenKeyPrompt };
			const hasAny = Boolean(
				settings.publicEmbedding(config?.embedding)?.hasKey
				|| settings.publicVision(config?.vision)?.hasKey
				|| settings.publicAsr(config?.asr)?.hasKey
			);
			return { showQwenKeyPrompt: !hasAny, state: '' };
		} catch {
			return { showQwenKeyPrompt: false, state: '' }; // 读不到配置就别打扰
		}
	}

	function stateBody(kbId) {
		const kbs = store.listKbs();
		const active = kbId || kbs[0]?.id || '';
		return {
			ok: true,
			root: store.root,
			token,
			kbs,
			kbId: active,
			nodes: active ? store.listNodes(active) : [],
			stats: store.stats(),
			progress: progressOf(),
			capabilities: capabilities(),
			onboarding: onboardingView(),
		};
	}

	async function handleUpload(req, res) {
		const url = new URL(req.url ?? '/', 'http://local');
		const kbId = url.searchParams.get('kb') || '';
		const parentId = url.searchParams.get('parent') || '';
		const kb = kbId ? store.getKb(kbId) : null;
		if (!kb) return fail(res, 400, '知识库不存在');
		const filename = filenameFromHeader(req) || 'file';
		const ext = extOf(filename);
		if (!SUPPORTED_EXTENSIONS.has(ext)) return fail(res, 415, `不支持的文件类型：.${ext || '?'}`);

		const limitBytes = limitFor(ext);
		const declared = Number(req.headers['content-length']);
		if (Number.isFinite(declared) && declared > limitBytes) {
			return fail(res, 413, `文件超过上限（${Math.round(limitBytes / 1048576)} MB）`);
		}

		const docId = newId('d');
		const tmpPath = path.join(store.tmpDir, `${docId}.part`);
		const hash = createHash('sha256');
		let size = 0;
		let aborted = false;
		req.on('data', (chunk) => {
			size += chunk.length;
			if (size > limitBytes) aborted = true;
			hash.update(chunk);
		});
		try {
			await streamPipeline(req, createWriteStream(tmpPath));
		} catch (error) {
			try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
			return fail(res, 400, `上传中断：${error instanceof Error ? error.message : String(error)}`);
		}
		if (aborted) {
			try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
			return fail(res, 413, `文件超过上限（${Math.round(limitBytes / 1048576)} MB）`);
		}
		if (size === 0) {
			try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
			return fail(res, 400, '文件是空的');
		}

		const finalPath = path.join(store.filesDir, `${docId}.${ext}`);
		fs.renameSync(tmpPath, finalPath);
		// 图片没有文字层，只有在开了「图片理解」时才需要进队列
		const indexed = isIndexable(ext);
		const needsVision = isVisionExtension(ext) && Boolean(vision?.enabled);
		const indexable = indexed || needsVision;
		const node = store.createNode({
			id: docId,
			kbId,
			parentId: parentId || null,
			kind: 'doc',
			name: sanitizeName(filename, `未命名.${ext}`),
			now: nowMs(),
			ext,
			mime: MIME_BY_EXT[ext] ?? 'application/octet-stream',
			bytes: size,
			filePath: finalPath,
			status: indexable ? 'pending' : 'ready',
		});
		store.raw.q(`UPDATE nodes SET sha256 = ? WHERE id = ?`).run(hash.digest('hex'), docId);
		if (indexable && pipeline) pipeline.enqueue(docId);
		// Office 文件先把原版式预览排在后台（失败不影响上传本身）
		if (previewer?.supports?.(ext) && previewer.available?.()) {
			previewer.ensure(node, { priority: 'background' })
				.catch((error) => logger?.warn?.(`[knowledge-base] preview prewarm failed for ${filename}: ${error?.message || error}`));
		}
		return sendJson(res, 200, {
			ok: true,
			node: store.getNode(docId),
			indexable,
			notice: indexable ? '' : '这是一张图片，只做预览，不进正文索引。',
		});
	}

	const routes = [];

	routes.push({
		kind: 'exact',
		path: `${API_BASE}/state`,
		handler: (req, res) => {
			if (!guard(origin, req).ok) return fail(res, 403, 'forbidden');
			const url = new URL(req.url ?? '/', 'http://local');
			return sendJson(res, 200, stateBody(url.searchParams.get('kb') || ''));
		},
	});

	routes.push({
		kind: 'exact',
		path: `${API_BASE}/node`,
		handler: async (req, res) => {
			if (req.method !== 'POST') return fail(res, 405, '只接受 POST');
			if (!guard(origin, req).ok) return fail(res, 403, 'forbidden');
			const body = await readBody(req);
			if (!body.ok) return fail(res, 400, '请求体不是合法 JSON');
			const { action } = body.value;
			const now = nowMs();
			try {
				if (action === 'create-kb') {
					const kb = store.createKb({ id: newId('k'), name: sanitizeName(body.value.name, '新知识库'), now });
					return sendJson(res, 200, { ...stateBody(kb.id), created: kb });
				}
				if (action === 'rename-kb') {
					store.renameKb(String(body.value.id), sanitizeName(body.value.name, '知识库'), now);
					return sendJson(res, 200, stateBody(String(body.value.id)));
				}
				if (action === 'delete-kb') {
					store.deleteKb(String(body.value.id));
					return sendJson(res, 200, stateBody(''));
				}
				if (action === 'create') {
					const kbId = String(body.value.kbId ?? '');
					const parentId = body.value.parentId ? String(body.value.parentId) : null;
					const kind = body.value.kind === 'folder' ? 'folder' : 'doc';
					const node = store.createNode({
						id: newId(kind === 'folder' ? 'f' : 'd'),
						kbId,
						parentId,
						kind,
						name: sanitizeName(body.value.name, kind === 'folder' ? '新建文件夹' : '新建文档'),
						now,
						status: 'ready',
					});
					return sendJson(res, 200, { ok: true, node, nodes: store.listNodes(kbId) });
				}
				if (action === 'rename') {
					const node = store.getNode(String(body.value.id));
					if (!node) return fail(res, 404, '节点不存在');
					store.renameNode(node.id, sanitizeName(body.value.name, node.name), now);
					return sendJson(res, 200, { ok: true, nodes: store.listNodes(node.kbId) });
				}
				if (action === 'move') {
					const node = store.getNode(String(body.value.id));
					if (!node) return fail(res, 404, '节点不存在');
					store.moveNode(node.id, body.value.parentId ? String(body.value.parentId) : null,
						Number(body.value.index), now);
					return sendJson(res, 200, { ok: true, nodes: store.listNodes(node.kbId) });
				}
				if (action === 'delete') {
					const node = store.getNode(String(body.value.id));
					if (!node) return fail(res, 404, '节点不存在');
					const result = store.deleteNode(node.id);
					return sendJson(res, 200, { ok: true, removed: result.removed, nodes: store.listNodes(node.kbId) });
				}
				return fail(res, 400, `未知操作 ${action}`);
			} catch (error) {
				logger?.warn?.(`[knowledge-base] node action ${action} failed: ${error instanceof Error ? error.message : String(error)}`);
				return fail(res, 400, error instanceof Error ? error.message : '操作失败');
			}
		},
	});

	routes.push({
		kind: 'exact',
		path: `${API_BASE}/upload`,
		handler: (req, res) => {
			if (req.method !== 'POST') return fail(res, 405, '只接受 POST');
			if (!guard(origin, req).ok) return fail(res, 403, 'forbidden');
			return handleUpload(req, res).catch((error) => {
				logger?.error?.('[knowledge-base] upload failed', error);
				if (!res.headersSent) fail(res, 500, '上传失败');
			});
		},
	});

	// ── 分片上传（大文件）：init → chunk*N → complete ───────────────────
	routes.push({
		kind: 'exact',
		path: `${API_BASE}/upload/init`,
		handler: async (req, res) => {
			if (req.method !== 'POST') return fail(res, 405, '只接受 POST');
			if (!guard(origin, req).ok) return fail(res, 403, 'forbidden');
			const body = await readBody(req);
			if (!body.ok) return fail(res, 400, '请求体不是合法 JSON');
			try {
				const session = chunked.init({
					kbId: body.value.kbId,
					parentId: body.value.parentId,
					name: body.value.name,
					size: body.value.size,
				});
				return sendJson(res, 200, { ok: true, ...session });
			} catch (error) {
				return fail(res, 400, error instanceof Error ? error.message : '初始化上传失败');
			}
		},
	});

	routes.push({
		kind: 'exact',
		path: `${API_BASE}/upload/chunk`,
		handler: (req, res) => {
			if (req.method !== 'POST') return fail(res, 405, '只接受 POST');
			if (!guard(origin, req).ok) return fail(res, 403, 'forbidden');
			const url = new URL(req.url ?? '/', 'http://local');
			return chunked.put({
				uploadId: url.searchParams.get('uploadId') ?? '',
				index: url.searchParams.get('index') ?? '',
				req,
			})
				.then((result) => sendJson(res, 200, { ok: true, ...result }))
				.catch((error) => fail(res, 400, error instanceof Error ? error.message : '分片写入失败'));
		},
	});

	routes.push({
		kind: 'exact',
		path: `${API_BASE}/upload/complete`,
		handler: async (req, res) => {
			if (req.method !== 'POST') return fail(res, 405, '只接受 POST');
			if (!guard(origin, req).ok) return fail(res, 403, 'forbidden');
			const body = await readBody(req);
			if (!body.ok) return fail(res, 400, '请求体不是合法 JSON');
			try {
				const result = await chunked.complete({ uploadId: body.value.uploadId });
				if (!result.duplicated) pipeline?.enqueue?.(result.node.id);
				return sendJson(res, 200, { ok: true, node: result.node, duplicated: result.duplicated });
			} catch (error) {
				return fail(res, 400, error instanceof Error ? error.message : '合并失败');
			}
		},
	});

	routes.push({
		kind: 'exact',
		path: `${API_BASE}/upload/abort`,
		handler: async (req, res) => {
			if (req.method !== 'POST') return fail(res, 405, '只接受 POST');
			if (!guard(origin, req).ok) return fail(res, 403, 'forbidden');
			const body = await readBody(req);
			if (!body.ok) return fail(res, 400, '请求体不是合法 JSON');
			try {
				chunked.abort({ uploadId: body.value.uploadId });
				return sendJson(res, 200, { ok: true });
			} catch (error) {
				return fail(res, 400, error instanceof Error ? error.message : '取消失败');
			}
		},
	});

	routes.push({
		kind: 'exact',
		path: `${API_BASE}/search`,
		handler: async (req, res) => {
			if (!guard(origin, req).ok) return fail(res, 403, 'forbidden');
			const url = new URL(req.url ?? '/', 'http://local');
			const query = (url.searchParams.get('q') ?? '').trim();
			const kb = url.searchParams.get('kb') ?? '';
			const mode = url.searchParams.get('mode') === 'hybrid' ? 'hybrid' : 'keyword';
			const limit = clampInt(url.searchParams.get('limit'), 1, 50, 20);
			if (!query) return sendJson(res, 200, { ok: true, hits: [], mode, total: 0 });
			try {
				const result = await index.search({ query, kbIds: kb ? [kb] : [], limit, mode });
				return sendJson(res, 200, { ok: true, ...result });
			} catch (error) {
				return fail(res, 500, `检索失败：${error instanceof Error ? error.message : String(error)}`);
			}
		},
	});

	routes.push({
		kind: 'exact',
		path: `${API_BASE}/dashboard`,
		handler: (req, res) => {
			if (!guard(origin, req).ok) return fail(res, 403, 'forbidden');
			try {
				const data = store.dashboard(nowMs());
				return sendJson(res, 200, { ok: true, ...data, capabilities: capabilities() });
			} catch (error) {
				return fail(res, 500, `读取统计失败：${error instanceof Error ? error.message : String(error)}`);
			}
		},
	});

	routes.push({
		kind: 'exact',
		path: `${API_BASE}/settings`,
		handler: async (req, res) => {
			if (!guard(origin, req).ok) return fail(res, 403, 'forbidden');
			const snapshot = () => {
				const visionView = settings.publicVision(config?.vision);
			const asrView = settings.publicAsr(config?.asr);
				return {
					ok: true,
					embedding: settings.publicEmbedding(config?.embedding),
					vision: { ...visionView, preset: presetOf(visionView.baseUrl) },
					asr: asrView,
					visionPresets: VISION_PRESETS,
					status: embedder.describe(),
					visionStatus: vision?.describe?.() ?? { configured: false, enabled: false, model: '' },
					stats: store.stats(),
				};
			};
			if (req.method === 'GET') return sendJson(res, 200, snapshot());
			if (req.method !== 'POST') return fail(res, 405, '只接受 GET / POST');
			const body = await readBody(req);
			if (!body.ok) return fail(res, 400, '请求体不是合法 JSON');
			const value = body.value && typeof body.value === 'object' ? body.value : {};
			// 支持 { embedding: {...} } / { vision: {...} }；也兼容老的「直接把字段放在顶层」
			const jobs = [];
			if (value.embedding && typeof value.embedding === 'object') jobs.push(['embedding', value.embedding]);
			if (value.vision && typeof value.vision === 'object') jobs.push(['vision', value.vision]);
			if (value.asr && typeof value.asr === 'object') jobs.push(['asr', value.asr]);
			if (!jobs.length) jobs.push(['embedding', value]);

			for (const [section, patch] of jobs) {
				if (patch.enabled) {
					const baseUrl = String(patch.baseUrl ?? '').trim();
					const shared = patch.useShared === true || settings.asr().useShared === true;
					// 勾了「沿用连接」时不要求自己填地址（用向量的那套）
					if (!(section === 'asr' && shared) && !/^https?:\/\//i.test(baseUrl)) {
						return fail(res, 400, '接口地址要以 http:// 或 https:// 开头');
					}
					if (!String(patch.model ?? '').trim()) return fail(res, 400, '要填模型名');
				}
				const saved = section === 'vision' ? settings.saveVision(patch)
					: section === 'asr' ? settings.saveAsr(patch)
						: settings.saveEmbedding(patch);
				if (!saved.ok) return fail(res, 500, '写入设置失败，检查一下磁盘权限');
			}
			// 保存后立刻刷新各客户端的缓存配置（它们启动时解析一次，不刷新就一直用旧值）
			try { asr?.refresh?.(); } catch { /* ignore */ }
			try { vision?.refresh?.(); } catch { /* ignore */ }
			return sendJson(res, 200, snapshot());
		},
	});

	// ── 会话内上传：等用户确认 ──────────────────────────────────────────
	routes.push({
		kind: 'exact',
		path: `${API_BASE}/pending`,
		handler: async (req, res) => {
			if (req.method !== 'GET') return fail(res, 405, '只接受 GET');
			if (!guard(origin, req).ok) return fail(res, 403, 'forbidden');
			return sendJson(res, 200, { ok: true, items: pending?.list?.() ?? [] });
		},
	});

	routes.push({
		kind: 'exact',
		path: `${API_BASE}/pending/confirm`,
		handler: async (req, res) => {
			if (req.method !== 'POST') return fail(res, 405, '只接受 POST');
			if (!guard(origin, req).ok) return fail(res, 403, 'forbidden');
			const body = await readBody(req);
			if (!body.ok) return fail(res, 400, '请求体不是合法 JSON');
			const value = body.value && typeof body.value === 'object' ? body.value : {};
			const pendingId = typeof value.pendingId === 'string' ? value.pendingId.trim() : '';
			const item = pending?.get?.(pendingId);
			if (!item) return fail(res, 404, '这次确认已经过期了，重新发起一次上传吧');
			if (!uploader) return fail(res, 500, '上传组件没初始化');
			const merged = {
				...item.args,
				kbId: typeof value.kbId === 'string' ? value.kbId : '',
				kbName: typeof value.kbName === 'string' ? value.kbName : '',
				createKb: value.createKb === true,
				folder: typeof value.folder === 'string' ? value.folder : (item.args?.folder ?? ''),
				onConflict: ['rename', 'replace', 'skip'].includes(value.onConflict) ? value.onConflict : 'rename',
			};
			const result = await uploader.upload(merged).catch((error) => ({
				ok: false,
				summary: `入库失败：${error instanceof Error ? error.message : String(error)}`,
			}));
			pending.settle(pendingId, result);
			return sendJson(res, 200, result);
		},
	});

	routes.push({
		kind: 'exact',
		path: `${API_BASE}/pending/cancel`,
		handler: async (req, res) => {
			if (req.method !== 'POST') return fail(res, 405, '只接受 POST');
			if (!guard(origin, req).ok) return fail(res, 403, 'forbidden');
			const body = await readBody(req);
			if (!body.ok) return fail(res, 400, '请求体不是合法 JSON');
			const value = body.value && typeof body.value === 'object' ? body.value : {};
			const pendingId = typeof value.pendingId === 'string' ? value.pendingId.trim() : '';
			if (!pending?.get?.(pendingId)) return fail(res, 404, '这个确认已经结束了');
			pending.settle(pendingId, { ok: false, cancelled: true, summary: '已取消，没有写入任何文件' });
			return sendJson(res, 200, { ok: true });
		},
	});

	// ── 首次引导：一步配好千问 API Key（向量 / 图片 / 语音三项全开）─────────
	routes.push({
		kind: 'exact',
		path: `${API_BASE}/onboarding/qwen`,
		handler: async (req, res) => {
			if (req.method !== 'POST') return fail(res, 405, '只接受 POST');
			if (!guard(origin, req).ok) return fail(res, 403, 'forbidden');
			const body = await readBody(req);
			if (!body.ok) return fail(res, 400, '请求体不是合法 JSON');
			const value = body.value && typeof body.value === 'object' ? body.value : {};

			// 「稍后再说」：记住选择，以后不再自动弹
			if (value.dismiss === true) {
				settings.saveOnboarding({ qwenKeyPrompt: 'later', at: Date.now() });
				return sendJson(res, 200, { ok: true, onboarding: onboardingView() });
			}

			const apiKey = typeof value.apiKey === 'string' ? value.apiKey.trim() : '';
			if (!apiKey) return fail(res, 400, '要填 API Key');
			const baseUrl = 'https://dashscope.aliyuncs.com/compatible-mode/v1';

			// 先用这把 Key 探一下 embeddings，通了才保存
			try {
				const probe = createEmbedder({ config: { enabled: true, baseUrl, model: 'text-embedding-v4', apiKey }, logger });
				const result = await probe.probe();
				if (!result?.ok) {
					return sendJson(res, 200, { ok: false, error: result?.error ? `这个 Key 没通过验证：${result.error}` : '这个 Key 没通过验证，检查一下有没有复制完整' });
				}
			} catch (error) {
				return sendJson(res, 200, { ok: false, error: `验证失败：${error instanceof Error ? error.message : String(error)}` });
			}

			// 三项全开：向量 + 图片共用这把 Key，语音转写沿用同一连接
			settings.saveEmbedding({ enabled: true, baseUrl, model: 'text-embedding-v4', apiKey });
			settings.saveVision({ enabled: true, baseUrl, model: 'qwen3-vl-plus', apiKey, useShared: true });
			settings.saveAsr({ provider: 'qwen', model: 'qwen3-asr-flash', enabled: true, useShared: true, baseUrl: '', clearKey: true });
			settings.saveOnboarding({ qwenKeyPrompt: 'done', at: Date.now() });
			try { asr?.refresh?.(); } catch { /* ignore */ }
			try { vision?.refresh?.(); } catch { /* ignore */ }
			try { embedder?.refresh?.(); } catch { /* ignore */ }
			return sendJson(res, 200, { ok: true, onboarding: onboardingView(), capabilities: capabilities() });
		},
	});

	routes.push({
		kind: 'exact',
		path: `${API_BASE}/vision-test`,
		handler: async (req, res) => {
			if (req.method !== 'POST') return fail(res, 405, '只接受 POST');
			if (!guard(origin, req).ok) return fail(res, 403, 'forbidden');
			const body = await readBody(req);
			if (!body.ok) return fail(res, 400, '请求体不是合法 JSON');
			const form = body.value && typeof body.value === 'object' ? body.value : {};
			// 用表单里正在填的值测，不必先保存
			const saved = settings.vision();
			// 图片理解常和向量检索同一个服务商：没单独填 key 就复用嵌入那把
			const fallbackKey = settings.embedding().apiKey || process.env.DSH_KB_EMBEDDING_KEY || '';
			const probeClient = createVisionClient({
				resolve: () => ({
					enabled: true,
					baseUrl: typeof form.baseUrl === 'string' && form.baseUrl.trim() ? form.baseUrl : saved.baseUrl,
					model: typeof form.model === 'string' && form.model.trim() ? form.model : saved.model,
					apiKey: (typeof form.apiKey === 'string' && form.apiKey.trim()) ? form.apiKey.trim() : (saved.apiKey || fallbackKey),
				}),
				logger,
			});
			try {
				return sendJson(res, 200, { ok: true, probe: await probeClient.probe() });
			} catch (error) {
				return sendJson(res, 200, { ok: true, probe: { ok: false, error: error instanceof Error ? error.message : String(error) } });
			}
		},
	});

	routes.push({
		kind: 'exact',
		path: `${API_BASE}/asr-test`,
		handler: async (req, res) => {
			if (req.method !== 'POST') return fail(res, 405, '只接受 POST');
			if (!guard(origin, req).ok) return fail(res, 403, 'forbidden');
			const body = await readBody(req);
			if (!body.ok) return fail(res, 400, '请求体不是合法 JSON');
			const formData = body.value && typeof body.value === 'object' ? body.value : {};
			const saved = settings.asrEffective();
			const probe = await testAsr({
				provider: typeof formData.provider === 'string' && formData.provider.trim() ? formData.provider : saved.provider,
				baseUrl: typeof formData.baseUrl === 'string' && formData.baseUrl.trim() ? formData.baseUrl : saved.baseUrl,
				model: typeof formData.model === 'string' && formData.model.trim() ? formData.model : saved.model,
				apiKey: typeof formData.apiKey === 'string' && formData.apiKey.trim() ? formData.apiKey : saved.apiKey,
			});
			return sendJson(res, 200, { ok: true, probe });
		},
	});

	routes.push({
		kind: 'exact',
		path: `${API_BASE}/embedding-test`,
		handler: async (req, res) => {
			if (req.method !== 'POST') return fail(res, 405, '只接受 POST');
			if (!guard(origin, req).ok) return fail(res, 403, 'forbidden');
			const body = await readBody(req);
			if (!body.ok) return fail(res, 400, '请求体不是合法 JSON');
			const form = body.value && typeof body.value === 'object' ? body.value : {};
			// 用「表单里正在填的值」测，不必先保存；key 没填就沿用已保存的
			const saved = settings.embedding();
			const probe = createEmbedder({
				config: {
					enabled: true,
					baseUrl: typeof form.baseUrl === 'string' ? form.baseUrl : saved.baseUrl,
					model: typeof form.model === 'string' ? form.model : saved.model,
					apiKey: (typeof form.apiKey === 'string' && form.apiKey.trim()) ? form.apiKey.trim() : saved.apiKey,
				},
				logger,
			});
			try {
				const result = await probe.probe();
				// 探测失败也走 200：外层 ok 表示"请求处理成功"，probe.ok 表示"接口通不通"
				return sendJson(res, 200, { ok: true, probe: result });
			} catch (error) {
				return sendJson(res, 200, { ok: true, probe: { ok: false, error: error instanceof Error ? error.message : String(error) } });
			}
		},
	});

	routes.push({
		kind: 'exact',
		path: `${API_BASE}/purge-previews`,
		handler: (req, res) => {
			if (req.method !== 'POST') return fail(res, 405, '只接受 POST');
			if (!guard(origin, req).ok) return fail(res, 403, 'forbidden');
			let cleared = 0;
			for (const row of store.raw.q(`SELECT id FROM nodes WHERE kind = 'doc'`).all()) {
				const node = store.getNode(row.id);
				if (node && previewer?.supports?.(node.ext)) {
					previewer.invalidate(node);
					cleared += 1;
				}
			}
			return sendJson(res, 200, { ok: true, cleared });
		},
	});

	routes.push({
		kind: 'exact',
		path: `${API_BASE}/reindex-all`,
		handler: (req, res) => {
			if (req.method !== 'POST') return fail(res, 405, '只接受 POST');
			if (!guard(origin, req).ok) return fail(res, 403, 'forbidden');
			const count = pipeline.reindexAll();
			return sendJson(res, 200, { ok: true, queued: count });
		},
	});

	routes.push({
		kind: 'exact',
		path: `${API_BASE}/ask`,
		handler: async (req, res) => {
			if (req.method !== 'POST') return fail(res, 405, '只接受 POST');
			if (!guard(origin, req).ok) return fail(res, 403, 'forbidden');
			const body = await readBody(req);
			if (!body.ok) return fail(res, 400, '请求体不是合法 JSON');
			const nodeId = String(body.value.docId ?? '');
			const question = typeof body.value.question === 'string' ? body.value.question.trim() : '';
			const node = nodeId ? store.getNode(nodeId) : null;
			if (node && node.kind === 'doc') {
				const crumb = store.breadcrumb(node.id);
				const prompt = [
					'请基于我的个人知识库回答。',
					`文档：《${node.name}》（${crumb}）`,
					`docId: ${node.id}`,
					'先用 kb_read 读这篇文档里相关的部分（必要时用 kb_search 定位），再回答；',
					'回答里标注出处（文件名 + 章节或页码），不要编造文档里没有的内容。',
					question ? `\n我的问题：${question}` : '\n我的问题：',
				].join('\n');
				return sendJson(res, 200, { ok: true, prompt });
			}
			const kbId = String(body.value.kbId ?? '');
			const kb = kbId ? store.getKb(kbId) : null;
			const prompt = [
				kb ? `请基于我的个人知识库「${kb.name}」回答。` : '请基于我的个人知识库回答。',
				kb ? `kbId: ${kb.id}（在 kb_search 的 kbIds 里传它）` : '先用 kb_list 看看有哪些知识库。',
				'先用 kb_search 检索，再用 kb_read 读片段周围的正文，然后回答；标注出处，不要编造。',
				question ? `\n我的问题：${question}` : '\n我的问题：',
			].join('\n');
			return sendJson(res, 200, { ok: true, prompt });
		},
	});

	// ── /doc?id=<id>&action=meta|text|raw|preview|reindex ─────────────────
	// 说明：这一版 webServer 的前缀路由没有接管 /api 下的自定义前缀（会落到 API
	// 网关并拿到 401），所以文档相关操作统一走一条 exact 路由 + 查询参数。
	routes.push({
		kind: 'exact',
		path: `${API_BASE}/doc`,
		handler: async (req, res) => {
			const url = new URL(req.url ?? '/', 'http://local');
			const action = url.searchParams.get('action') ?? '';
			const id = url.searchParams.get('id') ?? '';
			// 二进制预览要能被 <img>/<iframe> 直接取，而它们带不了自定义头：
			// 这时改用一次性启动令牌（令牌只通过需要自定义头的 /state 下发）。
			const byToken = (action === 'raw' || action === 'preview' || action === 'page' || action === 'thumb'
				|| action === 'play' || action === 'poster' || action === 'subtitle')
				&& Boolean(token) && url.searchParams.get('t') === token;
			if (!byToken && !guard(origin, req).ok) return fail(res, 403, 'forbidden');
			const node = id ? store.getNode(id) : null;
			if (!node || node.kind !== 'doc') return fail(res, 404, '文档不存在');

			// 表格文件：直接给单元格网格，界面画成表格（比 LibreOffice 的 PDF 页更可靠，
			// 因为 xlsx 转 PDF 会按工作表自带的页面设置把宽表裁掉）
			if (action === 'grid') {
				const filePath = store.raw.q('SELECT file_path AS filePath FROM nodes WHERE id = ?').get(node.id)?.filePath;
				if (!filePath || !fs.existsSync(filePath)) return fail(res, 404, '原始文件不见了');
				try {
					const grid = gridOf(fs.readFileSync(filePath), String(node.ext || '').toLowerCase());
					if (!grid) return fail(res, 400, '这个格式没有表格视图');
					return sendJson(res, 200, { ok: true, ...grid });
				} catch (error) {
					const reason = error instanceof Error ? error.message : String(error);
					logger?.warn?.(`[knowledge-base] grid parse failed for ${node.name}: ${reason}`);
					return fail(res, 500, reason);
				}
			}

			if (action === 'text') {
				const offset = clampInt(url.searchParams.get('offset'), 0, 100 * 1024 * 1024, 0);
				const limit = clampInt(url.searchParams.get('limit'), 200, 40000, 8000);
				const full = store.getText(node.id);
				const end = Math.min(full.length, offset + limit);
				return sendJson(res, 200, {
					ok: true,
					node,
					breadcrumb: store.breadcrumb(node.id),
					totalChars: full.length,
					offset,
					end,
					text: full.slice(offset, end),
					hasMore: end < full.length,
				});
			}

			if (action === 'raw') {
				const filePath = store.raw.q(`SELECT file_path AS filePath FROM nodes WHERE id = ?`).get(node.id)?.filePath;
				if (!filePath || !fs.existsSync(filePath)) return fail(res, 404, '原始文件不见了');
				const download = url.searchParams.get('download') === '1';
				return serveFile(res, filePath, node.mime || 'application/octet-stream', {
					download,
					name: node.name,
					cache: 'private, max-age=60',
					req,
				});
			}

			// 媒体播放：转码过的给转码产物，原生格式直接给原文件（都支持 Range）
			if (action === 'play') {
				const row = store.raw.q(`SELECT file_path AS filePath, play_path AS playPath, mime
					FROM nodes WHERE id = ?`).get(node.id);
				const target = row?.playPath && fs.existsSync(row.playPath) ? row.playPath : row?.filePath;
				if (!target || !fs.existsSync(target)) return fail(res, 404, '原始文件不见了');
				const targetExt = path.extname(target).slice(1).toLowerCase();
				return serveFile(res, target, MIME_BY_EXT[targetExt] || node.mime || 'application/octet-stream', {
					cache: 'private, max-age=300',
					req,
				});
			}

			// 媒体封面（视频抽帧 / 音频内嵌封面）
			if (action === 'poster') {
				const row = store.raw.q(`SELECT poster_path AS posterPath FROM nodes WHERE id = ?`).get(node.id);
				if (!row?.posterPath || !fs.existsSync(row.posterPath)) return fail(res, 404, '没有封面');
				return serveFile(res, row.posterPath, 'image/jpeg', { cache: 'private, max-age=3600', req });
			}

			// 字幕：播放器 <track> 直接取 WebVTT
			if (action === 'subtitle') {
				const row = store.raw.q(`SELECT subtitle_path AS subtitlePath FROM nodes WHERE id = ?`).get(node.id);
				if (!row?.subtitlePath || !fs.existsSync(row.subtitlePath)) return fail(res, 404, '这个文件没有字幕');
				return serveFile(res, row.subtitlePath, 'text/vtt; charset=utf-8', { cache: 'private, max-age=300', req });
			}

			// 手工挂字幕：body 是字幕文件原始字节，文件名走 x-kb-filename
			if (action === 'attach' && req.method === 'POST') {
				const limit = 8 * 1024 * 1024;
				const chunks = [];
				let size = 0;
				try {
					await new Promise((resolve, reject) => {
						req.on('data', (chunk) => {
							size += chunk.length;
							if (size > limit) {
								reject(new Error('字幕文件超过 8 MB'));
								return;
							}
							chunks.push(chunk);
						});
						req.on('end', resolve);
						req.on('error', reject);
					});
				} catch (error) {
					return fail(res, 413, error instanceof Error ? error.message : '读取失败');
				}
				if (!size) return fail(res, 400, '字幕是空的');
				const name = filenameFromHeader(req) || 'subtitle.srt';
				const ext = extOf(name);
				try {
					const result = await pipeline.attachSubtitle({ docId: node.id, buffer: Buffer.concat(chunks), ext });
					return sendJson(res, 200, { ok: true, ...result });
				} catch (error) {
					return fail(res, 400, error instanceof Error ? error.message : '挂字幕失败');
				}
			}

			// 移除字幕
			if (action === 'detachsub' && req.method === 'POST') {
				try {
					return sendJson(res, 200, { ok: true, ...pipeline.detachSubtitle(node.id) });
				} catch (error) {
					return fail(res, 400, error instanceof Error ? error.message : '移除失败');
				}
			}

			// 逐页图片：界面自己画阅读器（不起浏览器 PDF 阅读器）
			if (action === 'previewinfo') {
				if (!previewer?.supports?.(node.ext)) return fail(res, 400, '这类文件没有逐页预览');
				try {
					const manifest = await previewer.ensurePages(node);
					// 缩略图栏要用的低分辨率版本，顺手在后台准备好
					previewer.ensureThumbs(node).catch(() => { /* 缩略图失败不影响正文 */ });
					return sendJson(res, 200, {
						ok: true,
						pages: manifest.pages,
						pageCount: manifest.pageCount,
						truncated: Boolean(manifest.truncated),
						partial: Boolean(manifest.partial),
						dpi: manifest.dpi,
						width: manifest.width,
						height: manifest.height,
					});
				} catch (error) {
					const code = error?.code === 'unavailable' ? 503 : 500;
					const reason = error instanceof Error ? error.message : String(error);
					logger?.warn?.(`[knowledge-base] page render failed for ${node.name}: ${reason}`);
					return fail(res, code, reason);
				}
			}

			if (action === 'page' || action === 'thumb') {
				if (!previewer?.supports?.(node.ext)) return fail(res, 400, '这类文件没有逐页预览');
				const page = clampInt(url.searchParams.get('n'), 1, 2000, 1);
				const isThumb = action === 'thumb';
				try {
					let file = isThumb ? previewer.thumbFile(node, page) : previewer.pageFile(node, page);
					if (!fs.existsSync(file)) {
						await (isThumb ? previewer.ensureThumbs(node) : previewer.ensurePages(node));
						file = isThumb ? previewer.thumbFile(node, page) : previewer.pageFile(node, page);
					}
					if (!fs.existsSync(file)) return fail(res, 404, `没有第 ${page} 页`);
					return serveFile(res, file, 'image/png', { cache: 'private, max-age=3600' });
				} catch (error) {
					return fail(res, 500, error instanceof Error ? error.message : '渲染失败');
				}
			}

			// 原版式预览：PDF/图片直接给原文件；Office 用宿主的 officeKit 转成 PDF 再看
			if (action === 'preview') {
				if (node.ext === 'pdf' || IMAGE_EXTENSIONS.has(node.ext)) {
					const filePath = store.raw.q(`SELECT file_path AS filePath FROM nodes WHERE id = ?`).get(node.id)?.filePath;
					if (!filePath || !fs.existsSync(filePath)) return fail(res, 404, '原始文件不见了');
					return serveFile(res, filePath, node.mime || 'application/octet-stream', { cache: 'private, max-age=60' });
				}
				if (!previewer?.supports?.(node.ext)) {
					return fail(res, 400, '这类文件没有原版式预览，请用文字阅读');
				}
				try {
					const pdfPath = await previewer.ensure(node, { priority: 'foreground' });
					return serveFile(res, pdfPath, 'application/pdf', { cache: 'no-store' });
				} catch (error) {
					const code = error?.code === 'unavailable' ? 503 : 500;
					const reason = error instanceof Error ? error.message : String(error);
					logger?.warn?.(`[knowledge-base] preview failed for ${node.name}: ${reason}`);
					return fail(res, code, reason);
				}
			}

			if (action === 'reindex' && req.method === 'POST') {
				// 图片在有「图片理解」时也能重建（会重新描述一遍）
				const canIndex = isIndexable(node.ext) || (isVisionExtension(node.ext) && Boolean(vision?.enabled));
				if (!canIndex) {
					return fail(res, 400, isVisionExtension(node.ext)
						? '图片没有正文索引；在设置里打开「图片理解」后可以重建'
						: '这个格式没有正文索引');
				}
				store.setDocStatus(node.id, 'pending', { error: null, updatedAt: nowMs() });
				pipeline.enqueue(node.id);
				return sendJson(res, 200, { ok: true, node: store.getNode(node.id) });
			}

			if (!action || action === 'meta') {
				return sendJson(res, 200, {
					ok: true,
					node,
					breadcrumb: store.breadcrumb(node.id),
					stats: store.stats(),
				});
			}
			return fail(res, 404, '未知的文档操作');
		},
	});

	// 对练模式（独立面板）：suggest / start / stream(SSE) / answer / finish / list / session
	if (exam) {
		const { routes: examRoutes } = createExamRoutes({ exam, origin: () => origin, logger });
		routes.push(...examRoutes);
	}

	return { routes, origin };
}

export { API_BASE, sendText, sendBytes, safeOrigin };
