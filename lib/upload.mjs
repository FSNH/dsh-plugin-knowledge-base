// ============================================================================
// 分片上传：大文件（视频/音频/大 PDF）切块传，断了能续，完成后再合并入库。
//
// 目录结构（都在库根目录下的 tmp/uploads 里，按上传会话隔离）：
//   tmp/uploads/<uploadId>/meta.json
//   tmp/uploads/<uploadId>/part-000000
//
// 设计要点：
//  · 单请求上传仍然保留（小文件走它更快）；这里只处理超过阈值的大文件。
//  · init 会回传「已收到的分片」，客户端据此跳过，天然支持断点续传。
//  · complete 时一边合并一边算 sha256，同库已有同内容就直接复用，不重复占空间。
//  · 超过 24 小时没动静的会话在启动时清掉，避免 tmp 越积越大。
// ============================================================================
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { pipeline as streamPipeline } from 'node:stream/promises';
import { extOf, newId, nowMs, sanitizeName } from './util.mjs';
import { MIME_BY_EXT, SUPPORTED_EXTENSIONS, mediaKindOf } from './extract.mjs';

const CHUNK_SIZE = 8 * 1024 * 1024;
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{7,63}$/i;

export function createChunkedUpload({ store, config, logger }) {
	const maxFileBytes = Number(config?.maxFileBytes) || 64 * 1024 * 1024;
	const maxVideoBytes = Number(config?.maxVideoBytes) || 1024 * 1024 * 1024;
	const maxAudioBytes = Number(config?.maxAudioBytes) || 300 * 1024 * 1024;
	const uploadsRoot = path.join(store.tmpDir, 'uploads');

	const limitFor = (ext) => {
		const kind = mediaKindOf(ext);
		if (kind === 'video') return maxVideoBytes;
		if (kind === 'audio') return maxAudioBytes;
		return maxFileBytes;
	};

	function ensureRoot() {
		fs.mkdirSync(uploadsRoot, { recursive: true });
	}

	function sessionDir(uploadId) {
		if (!ID_PATTERN.test(String(uploadId || ''))) throw new Error('上传会话不合法');
		return path.join(uploadsRoot, String(uploadId));
	}

	function readMeta(uploadId) {
		const dir = sessionDir(uploadId);
		try {
			return JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
		} catch {
			return null;
		}
	}

	function writeMeta(uploadId, meta) {
		const dir = sessionDir(uploadId);
		fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2));
	}

	function receivedParts(uploadId, parts) {
		const dir = sessionDir(uploadId);
		const out = [];
		for (let index = 0; index < parts; index += 1) {
			const file = path.join(dir, `part-${String(index).padStart(6, '0')}`);
			try {
				const stat = fs.statSync(file);
				if (stat.size > 0) out.push(index);
			} catch { /* 还没传 */ }
		}
		return out;
	}

	/** 清掉过期会话（启动时调用一次即可）。 */
	function purgeStale(now = nowMs()) {
		ensureRoot();
		let removed = 0;
		for (const name of fs.readdirSync(uploadsRoot)) {
			const dir = path.join(uploadsRoot, name);
			try {
				const stat = fs.statSync(dir);
				if (now - stat.mtimeMs > SESSION_TTL_MS) {
					fs.rmSync(dir, { recursive: true, force: true });
					removed += 1;
				}
			} catch { /* ignore */ }
		}
		if (removed) logger?.info?.(`[knowledge-base] 清掉 ${removed} 个过期上传会话`);
		return removed;
	}

	function init({ kbId, parentId, name, size }) {
		const kb = store.getKb(String(kbId || ''));
		if (!kb) throw new Error('知识库不存在');
		const safeName = sanitizeName(String(name || ''), '未命名');
		const ext = extOf(safeName);
		if (!SUPPORTED_EXTENSIONS.has(ext)) throw new Error(`不支持的文件类型：.${ext || '?'}`);
		const total = Number(size);
		const limit = limitFor(ext);
		if (!Number.isFinite(total) || total <= 0) throw new Error('文件大小不合法');
		if (total > limit) throw new Error(`文件超过上限（${Math.round(limit / 1048576)} MB）`);
		if (parentId) {
			const parent = store.getNode(String(parentId));
			if (!parent || parent.kbId !== kb.id) throw new Error('目标文件夹不存在');
		}

		ensureRoot();
		const uploadId = newId('up');
		const dir = path.join(uploadsRoot, uploadId);
		fs.mkdirSync(dir, { recursive: true });
		const parts = Math.max(1, Math.ceil(total / CHUNK_SIZE));
		const meta = {
			uploadId, kbId: kb.id, parentId: parentId ? String(parentId) : null,
			name: safeName, ext, size: total, parts, chunkSize: CHUNK_SIZE,
			createdAt: nowMs(), updatedAt: nowMs(),
		};
		writeMeta(uploadId, meta);
		return { ...meta, received: [] };
	}

	async function put({ uploadId, index, req }) {
		const meta = readMeta(uploadId);
		if (!meta) throw new Error('上传会话不存在或已过期');
		const slot = Number(index);
		if (!Number.isInteger(slot) || slot < 0 || slot >= meta.parts) throw new Error('分片序号越界');
		const dir = sessionDir(uploadId);
		const target = path.join(dir, `part-${String(slot).padStart(6, '0')}`);
		const tmp = `${target}.part`;
		await streamPipeline(req, createWriteStream(tmp));
		const stat = fs.statSync(tmp);
		if (stat.size === 0) {
			fs.rmSync(tmp, { force: true });
			throw new Error('分片是空的');
		}
		// 最后一片之外，小分片允许（客户端可能用更小的块），但要防超限
		if (stat.size > meta.chunkSize * 2) {
			fs.rmSync(tmp, { force: true });
			throw new Error('分片过大');
		}
		fs.renameSync(tmp, target);
		meta.updatedAt = nowMs();
		writeMeta(uploadId, meta);
		const received = receivedParts(uploadId, meta.parts);
		return { received, parts: meta.parts, bytes: stat.size };
	}

	/**
	 * 合并分片 → 落盘 → 建节点（入解析队列）。
	 * 同库已有相同 sha256 时删掉刚合并的文件，直接复用旧节点。
	 */
	async function complete({ uploadId }) {
		const meta = readMeta(uploadId);
		if (!meta) throw new Error('上传会话不存在或已过期');
		const dir = sessionDir(uploadId);
		const received = receivedParts(uploadId, meta.parts);
		if (received.length !== meta.parts) {
			throw new Error(`还有 ${meta.parts - received.length} 个分片没传完`);
		}

		const docId = newId('d');
		const finalPath = path.join(store.filesDir, `${docId}.${meta.ext}`);
		const hash = createHash('sha256');
		let total = 0;
		const out = createWriteStream(finalPath);
		for (let index = 0; index < meta.parts; index += 1) {
			const file = path.join(dir, `part-${String(index).padStart(6, '0')}`);
			// eslint-disable-next-line no-await-in-loop
			const buffer = await fs.promises.readFile(file);
			hash.update(buffer);
			total += buffer.length;
			if (!out.write(buffer)) {
				// eslint-disable-next-line no-await-in-loop
				await new Promise((resolve) => out.once('drain', resolve));
			}
		}
		await new Promise((resolve, reject) => out.end((error) => (error ? reject(error) : resolve())));
		const sha256 = hash.digest('hex');

		if (total !== meta.size) {
			fs.rmSync(finalPath, { force: true });
			fs.rmSync(dir, { recursive: true, force: true });
			throw new Error(`合并后大小不一致（期望 ${meta.size}，实际 ${total}）`);
		}

		// 去重：同库同内容直接复用
		const existing = store.raw.q(`SELECT id FROM nodes WHERE kb_id = ? AND sha256 = ? AND kind = 'doc' LIMIT 1`)
			.get(meta.kbId, sha256);
		if (existing) {
			fs.rmSync(finalPath, { force: true });
			fs.rmSync(dir, { recursive: true, force: true });
			return { node: store.getNode(existing.id), duplicated: true };
		}

		const node = store.createNode({
			id: docId,
			kbId: meta.kbId,
			parentId: meta.parentId,
			kind: 'doc',
			name: meta.name,
			now: nowMs(),
			ext: meta.ext,
			mime: MIME_BY_EXT[meta.ext] ?? 'application/octet-stream',
			bytes: total,
			filePath: finalPath,
			status: 'pending',
		});
		store.raw.q(`UPDATE nodes SET sha256 = ? WHERE id = ?`).run(sha256, docId);
		fs.rmSync(dir, { recursive: true, force: true });
		return { node: store.getNode(docId), duplicated: false };
	}

	function abort({ uploadId }) {
		const dir = sessionDir(uploadId);
		fs.rmSync(dir, { recursive: true, force: true });
		return { ok: true };
	}

	return { init, put, complete, abort, purgeStale, chunkSize: CHUNK_SIZE, limitFor };
}
