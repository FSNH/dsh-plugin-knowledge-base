// ============================================================================
// 会话内上传：把本地文件（或对话里生成的文本）放进知识库。
//
// 和面板上传走同一套落盘 + 入库流程（sha256 去重、新建节点、排队解析、预热预览），
// 区别只在于「源」是本地路径而不是 HTTP 请求体。
//
// 两条硬规则（用户定的）：
//   1. 不确定放哪个库就先问，不许自己猜，也不许自己建库（除非 createKb:true）
//   2. 知识库名字不能重复；文件名可以重复，但重名要先问（覆盖 / 改名 / 跳过）
// ============================================================================
import fs from 'node:fs';
import path from 'node:path';
import { MIME_BY_EXT, SUPPORTED_EXTENSIONS, isIndexable } from './extract.mjs';
import { isVisionExtension } from './vision.mjs';
import { newId, nowMs, sanitizeName, extOf, sha256Hex } from './util.mjs';

const MAX_WAIT_MS = 30_000;

function bytesText(bytes) {
	const value = Number(bytes) || 0;
	if (value < 1024) return `${value} B`;
	if (value < 1048576) return `${(value / 1024).toFixed(1)} KB`;
	return `${(value / 1048576).toFixed(1)} MB`;
}

export function createLocalUploader({ store, pipeline, previewer, vision, config, logger }) {
	function limits() {
		const maxFile = Number(config?.maxFileBytes) > 0 ? Number(config.maxFileBytes) : 64 * 1024 * 1024;
		const maxVideo = Number(config?.maxVideoBytes) > 0 ? Number(config.maxVideoBytes) : 1024 * 1024 * 1024;
		const maxAudio = Number(config?.maxAudioBytes) > 0 ? Number(config.maxAudioBytes) : 300 * 1024 * 1024;
		return { maxFile, maxVideo, maxAudio };
	}

	function limitFor(ext) {
		const { maxFile, maxVideo, maxAudio } = limits();
		if ((MIME_BY_EXT[ext] || '').startsWith('video/')) return maxVideo;
		if ((MIME_BY_EXT[ext] || '').startsWith('audio/')) return maxAudio;
		return maxFile;
	}

	function limitText(ext) {
		return `${Math.round(limitFor(ext) / 1048576)} MB`;
	}

	/** 库清单（给用户选）。 */
	function libraryList() {
		return store.listKbs().map((kb) => ({ id: kb.id, name: kb.name, docs: kb.docs ?? 0 }));
	}

	/**
	 * 决定往哪个库放。
	 * @returns {{ok:true, kb:object} | {ok:false, needsDecision:string, summary:string, libraries?:array, missing?:string}}
	 */
	function resolveLibrary({ kbId, kbName, createKb }) {
		const wantId = typeof kbId === 'string' ? kbId.trim() : '';
		const wantName = typeof kbName === 'string' ? kbName.trim() : '';
		const libraries = libraryList();

		if (wantId) {
			const kb = store.getKb(wantId);
			if (!kb) {
				return {
					ok: false,
					needsDecision: libraries.length ? 'pickLibrary' : 'createLibrary',
					summary: libraries.length
						? `没有 id 为 ${wantId} 的知识库。现有：${libraries.map((item) => `「${item.name}」`).join('、')}。放进哪个？`
						: '没有找到这个知识库，现在也还没有任何一个知识库。要新建一个吗？叫什么名字？',
					libraries,
				};
			}
			return { ok: true, kb };
		}

		if (wantName) {
			const hit = store.listKbs().find((kb) => kb.name.trim() === wantName);
			if (hit) {
				// 库名不能重复：同名已存在时不再新建，问清楚是复用还是换名字
				if (createKb) {
					return {
						ok: false,
						needsDecision: 'libraryExists',
						summary: `已经有叫「${wantName}」的知识库了（${hit.docs ?? 0} 篇），知识库名字不能重复。要放进这个已有的库，还是换个名字建新的？`,
						libraries: [{ id: hit.id, name: hit.name, docs: hit.docs ?? 0 }],
						missing: wantName,
					};
				}
				return { ok: true, kb: hit };
			}
			if (createKb) {
				const kb = store.createKb({ id: newId('k'), name: wantName, now: nowMs() });
				return { ok: true, kb, created: true };
			}
			return {
				ok: false,
				needsDecision: 'createLibrary',
				summary: libraries.length
					? `没有叫「${wantName}」的知识库。要新建它，还是放进现有的 ${libraries.map((item) => `「${item.name}」`).join('、')}？`
					: `现在还没有任何知识库。要新建一个叫「${wantName}」的吗？`,
				libraries,
				missing: wantName,
			};
		}

		if (!libraries.length) {
			return {
				ok: false,
				needsDecision: 'createLibrary',
				summary: '现在还没有任何知识库。要新建一个吗？叫什么名字？（也可以先在面板左下角「知识库」里手动建）',
				libraries: [],
			};
		}
		if (libraries.length === 1) {
			return {
				ok: false,
				needsDecision: 'pickLibrary',
				summary: `要放进「${libraries[0].name}」吗？确认一下，或者告诉我放到别的地方。`,
				libraries,
			};
		}
		return {
			ok: false,
			needsDecision: 'pickLibrary',
			summary: `有 ${libraries.length} 个知识库：${libraries.map((item) => `「${item.name}」`).join('、')}。放进哪一个？`,
			libraries,
		};
	}

	/** 「2026/周报」这种库内路径 → 逐级建文件夹，返回 parentId。 */
	function ensureFolder(kbId, folder) {
		const raw = typeof folder === 'string' ? folder.trim() : '';
		if (!raw || raw === '/') return null;
		const parts = raw.split(/[\\/]+/).map((item) => item.trim()).filter(Boolean);
		let parentId = null;
		for (const part of parts) {
			const existing = store.children(parentId, kbId).find((node) => node.kind === 'folder' && node.name === part);
			if (existing) {
				parentId = existing.id;
				continue;
			}
			const node = store.createNode({
				id: newId('f'), kbId, parentId, kind: 'folder', name: part, now: nowMs(), status: 'ready',
			});
			parentId = node.id;
		}
		return parentId;
	}

	/** 收集来源：本地路径 + 直接内容，逐个做基础校验。 */
	async function collectSources({ paths, content, name }) {
		const items = [];
		const skipped = [];
		const list = Array.isArray(paths) ? paths.filter((item) => typeof item === 'string' && item.trim()) : [];
		for (const raw of list) {
			const filePath = path.resolve(raw.trim());
			let stat;
			try {
				stat = await fs.promises.stat(filePath);
			} catch {
				skipped.push({ name: raw, reason: '文件不存在或没有读取权限' });
				continue;
			}
			if (stat.isDirectory()) {
				skipped.push({ name: raw, reason: '这是一个文件夹，只能传文件' });
				continue;
			}
			if (!stat.size) {
				skipped.push({ name: raw, reason: '文件是空的' });
				continue;
			}
			items.push({ kind: 'path', filePath, name: path.basename(filePath), bytes: stat.size });
		}
		if (typeof content === 'string' && content.length) {
			const fileName = sanitizeName(typeof name === 'string' && name.trim() ? name.trim() : '未命名.md', '未命名.md');
			const buffer = Buffer.from(content, 'utf8');
			items.push({ kind: 'text', name: fileName, bytes: buffer.length, buffer });
		}
		for (const item of items) {
			item.ext = extOf(item.name);
			if (!SUPPORTED_EXTENSIONS.has(item.ext)) {
				skipped.push({ name: item.name, reason: `不支持的文件类型：.${item.ext || '?'}` });
				item.bad = true;
				continue;
			}
			const limit = limitFor(item.ext);
			if (item.bytes > limit) {
				skipped.push({ name: item.name, reason: `超过大小上限（${limitText(item.ext)}）` });
				item.bad = true;
			}
		}
		return { items: items.filter((item) => !item.bad), skipped };
	}

	/** 同一个库里有同内容就直接复用，不重复占空间。 */
	function findSameContent(kbId, sha256) {
		if (!sha256) return null;
		const row = store.raw.q('SELECT id FROM nodes WHERE kb_id = ? AND sha256 = ? LIMIT 1').get(kbId, sha256);
		return row ? store.getNode(row.id) : null;
	}

	function findSameName(kbId, parentId, fileName) {
		return store.children(parentId, kbId).find((node) => node.kind === 'doc' && node.name === fileName) ?? null;
	}

	/** 重名时的备选名字：报告.md → 报告 (2).md */
	function uniqueName(kbId, parentId, fileName) {
		const ext = extOf(fileName);
		const base = ext ? fileName.slice(0, -(ext.length + 1)) : fileName;
		for (let i = 2; i < 500; i += 1) {
			const candidate = ext ? `${base} (${i}).${ext}` : `${base} (${i})`;
			if (!findSameName(kbId, parentId, candidate)) return candidate;
		}
		return `${base}-${Date.now()}${ext ? `.${ext}` : ''}`;
	}

	async function waitReady(nodeId, deadline) {
		while (Date.now() < deadline) {
			const node = store.getNode(nodeId);
			if (node && (node.status === 'ready' || node.status === 'failed')) return node;
			// eslint-disable-next-line no-await-in-loop
			await new Promise((resolve) => setTimeout(resolve, 400));
		}
		return store.getNode(nodeId);
	}

	/**
	 * 主入口：解析目标 → 校验 → 问重名 → 落盘入库。
	 * 需要用户决定的三种情况都返回 ok:false + needsDecision，且不写任何东西。
	 */
	async function upload(args = {}) {
		const onConflict = ['rename', 'replace', 'skip'].includes(args.onConflict) ? args.onConflict : 'ask';
		const target = resolveLibrary({ kbId: args.kbId, kbName: args.kbName, createKb: args.createKb === true });
		if (!target.ok) return target;

		const kb = target.kb;
		const sources = await collectSources({ paths: args.paths, content: args.content, name: args.name });
		if (!sources.items.length) {
			return {
				ok: true,
				kb: { id: kb.id, name: kb.name },
				created: Boolean(target.created),
				uploaded: [],
				skipped: sources.skipped,
				summary: sources.skipped.length
					? `没有可上传的文件：${sources.skipped.map((item) => `${item.name}（${item.reason}）`).join('；')}`
					: '没有收到文件。',
			};
		}

		// 先按内容去重（同库同内容直接复用，不再问）
		const deduped = [];
		const pending = [];
		for (const item of sources.items) {
			let buffer = item.buffer;
			if (item.kind === 'path') {
				try {
					// eslint-disable-next-line no-await-in-loop
					buffer = await fs.promises.readFile(item.filePath);
				} catch {
					sources.skipped.push({ name: item.name, reason: '读取文件失败' });
					continue;
				}
			}
			item.buffer = buffer;
			item.sha256 = sha256Hex(buffer);
			const same = findSameContent(kb.id, item.sha256);
			if (same) {
				deduped.push({ nodeId: same.id, name: same.name, path: same.path, bytes: same.bytes, reason: '同库已有相同内容，已复用' });
				continue;
			}
			pending.push(item);
		}

		if (!pending.length) {
			return {
				ok: true,
				kb: { id: kb.id, name: kb.name },
				created: Boolean(target.created),
				uploaded: [],
				deduped,
				skipped: sources.skipped,
				summary: `没有新文件要入库：${deduped.map((item) => item.name).join('、')} 已经在库里了。`,
			};
		}

		// 重名检查（文件名允许重复，但要先问用户怎么处理）
		const folderId = ensureFolder(kb.id, args.folder);
		const conflicts = [];
		for (const item of pending) {
			const same = findSameName(kb.id, folderId, item.name);
			if (same) conflicts.push({ name: item.name, nodeId: same.id, existingName: same.name, path: same.path });
		}
		if (conflicts.length && onConflict === 'ask') {
			return {
				ok: false,
				needsDecision: 'nameConflict',
				summary: `${conflicts.length === 1 ? `「${conflicts[0].name}」` : `${conflicts.length} 个文件`}在目标位置已经有同名文件。要覆盖、改名保留两份，还是跳过？`,
				kb: { id: kb.id, name: kb.name },
				conflicts,
				libraries: [],
			};
		}

		// 落盘入库
		const uploaded = [];
		for (const item of pending) {
			const sameName = findSameName(kb.id, folderId, item.name);
			if (sameName && onConflict === 'skip') {
				sources.skipped.push({ name: item.name, reason: '目标位置已有同名文件，按你的选择跳过' });
				continue;
			}
			let finalName = item.name;
			if (sameName && onConflict === 'rename') finalName = uniqueName(kb.id, folderId, item.name);
			if (sameName && onConflict === 'replace') {
				try {
					store.deleteNode(sameName.id);
				} catch (error) {
					sources.skipped.push({ name: item.name, reason: `删除旧文件失败：${error instanceof Error ? error.message : String(error)}` });
					continue;
				}
			}

			const docId = newId('d');
			const finalPath = path.join(store.filesDir, `${docId}.${item.ext}`);
			try {
				await fs.promises.writeFile(finalPath, item.buffer);
			} catch (error) {
				sources.skipped.push({ name: item.name, reason: `写入失败：${error instanceof Error ? error.message : String(error)}` });
				continue;
			}
			const indexable = isIndexable(item.ext) || (isVisionExtension(item.ext) && Boolean(vision?.enabled));
			const node = store.createNode({
				id: docId,
				kbId: kb.id,
				parentId: folderId,
				kind: 'doc',
				name: finalName,
				now: nowMs(),
				ext: item.ext,
				mime: MIME_BY_EXT[item.ext] ?? 'application/octet-stream',
				bytes: item.buffer.length,
				filePath: finalPath,
				status: indexable ? 'pending' : 'ready',
			});
			store.raw.q('UPDATE nodes SET sha256 = ? WHERE id = ?').run(item.sha256, docId);
			if (indexable && pipeline) {
				try { pipeline.enqueue(docId); } catch { /* ignore */ }
			}
			if (previewer?.supports?.(item.ext) && previewer.available?.()) {
				Promise.resolve(previewer.ensure(node, { priority: 'background' }))
					.catch((error) => logger?.warn?.(`[knowledge-base] preview prewarm failed: ${error?.message || error}`));
			}
			uploaded.push({
				nodeId: docId,
				name: finalName,
				// 给模型/用户看的是「2026 / 12月 / 周报.md」这种名字路径，不是 id 路径
				path: store.breadcrumb(docId),
				bytes: item.buffer.length,
				ext: item.ext,
				status: node.status,
			});
		}

		const deadline = Date.now() + MAX_WAIT_MS;
		if (args.wait === true) {
			for (const item of uploaded) {
				// eslint-disable-next-line no-await-in-loop
				const node = await waitReady(item.nodeId, deadline);
				if (node) {
					item.status = node.status;
					item.chars = node.chars ?? 0;
				}
			}
		}

		const parts = [];
		if (uploaded.length) parts.push(`已上传 ${uploaded.length} 个文件到「${kb.name}」`);
		if (target.created) parts.push('（新建了知识库）');
		if (deduped.length) parts.push(`${deduped.length} 个已存在，直接复用`);
		if (sources.skipped.length) parts.push(`${sources.skipped.length} 个跳过`);
		if (args.wait !== true && uploaded.some((item) => item.status === 'pending')) parts.push('解析在后台进行，稍后可用 kb_search 检索');

		return {
			ok: true,
			kb: { id: kb.id, name: kb.name },
			created: Boolean(target.created),
			folder: args.folder || '',
			uploaded,
			deduped,
			skipped: sources.skipped,
			summary: parts.join('，'),
		};
	}

	return { upload, resolveLibrary, ensureFolder };
}
