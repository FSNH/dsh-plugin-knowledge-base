// ============================================================================
// 解析流水线：抽取 → 渲染正文 → 分块 → 写索引。
//
// 单飞队列（可配并发 1-2）：上传请求立刻返回，解析在后台跑，前端轮询状态。
// 失败一定留下人能看懂的原因（扫描件没有文字层 / 加密 / 格式不支持 …）。
// ============================================================================
import fs from 'node:fs';
import path from 'node:path';
import { extract, mediaKindOf, isSubtitleExtension } from './extract.mjs';
import { renderDocument, chunkDocument } from './chunker.mjs';
import { describeImageFile, isVisionExtension } from './vision.mjs';
import { canPlayDirect, formatDuration } from './media.mjs';
import { parseSubtitles, cuesToChunks, cuesToText, cuesToVtt, formatTimestamp } from './subtitle.mjs';

function friendly(error) {
	const message = error instanceof Error ? error.message : String(error ?? '');
	if (!message) return '解析失败';
	if (/没有可抽取的文字层/.test(message)) return '这个文件没有可抽取的文字层（可能是扫描件或纯图片）';
	if (/已加密/.test(message)) return '文件已加密，无法抽取正文';
	if (/暂不支持/.test(message)) return message;
	if (/过大/.test(message)) return message;
	if (/ENOENT/.test(message)) return '文件不见了（可能被外部删除）';
	if (/图片理解未启用/.test(message)) return '图片理解未启用：设置里打开「图片理解」后重建索引即可';
	if (/缺 ffmpeg|ffmpeg 转码/.test(message)) return message;
	if (/转码没有产出/.test(message)) return '转码失败：这个文件可能损坏或编码不受支持';
	if (/命令超时/.test(message)) return '处理超时了（大文件转码很慢）：稍后再点「重新索引」';
	if (/HTTP 4|HTTP 5/.test(message)) return `图片理解接口报错：${message.slice(0, 200)}`;
	if (/timeout|timed out|aborted|abort/i.test(message)) {
		return '图片理解超时了（模型太久没返回）：再点一次「重新索引」重试，或在设置里换一个更快的视觉模型。';
	}
	return `解析失败：${message.slice(0, 300)}`;
}

export function createPipeline({ store, index, embedder, vision, logger, config, previewer, media, asr }) {
	const queue = [];
	const queued = new Set();
	let active = 0;
	const concurrency = Math.min(2, Math.max(1, Number(config?.parseConcurrency) || 1));
	const maxFileBytes = Number(config?.maxFileBytes) || 64 * 1024 * 1024;

	function kick() {
		while (active < concurrency && queue.length) {
			const nodeId = queue.shift();
			active += 1;
			ingest(nodeId)
				.catch((error) => logger?.warn?.(`[knowledge-base] ingest ${nodeId} crashed: ${error}`))
				.finally(() => {
					active -= 1;
					queued.delete(nodeId);
					kick();
				});
		}
	}

	function enqueue(nodeId) {
		if (!nodeId || queued.has(nodeId)) return;
		queued.add(nodeId);
		queue.push(nodeId);
		kick();
	}

	async function ingest(nodeId) {
		const node = store.getNode(nodeId);
		if (!node || node.kind !== 'doc') return;
		const filePath = store.raw.q(`SELECT file_path AS filePath FROM nodes WHERE id = ?`).get(nodeId)?.filePath;
		if (!filePath) {
			store.setDocStatus(nodeId, 'failed', { error: '缺少原始文件路径', updatedAt: Date.now() });
			return;
		}
		if (isVisionExtension(node.ext)) {
			await ingestImage(node, filePath);
			return;
		}
		if (isSubtitleExtension(node.ext)) {
			await ingestSubtitle(node, filePath);
			return;
		}
		if (mediaKindOf(node.ext)) {
			await ingestMedia(node, filePath);
			return;
		}
		store.setDocStatus(nodeId, 'parsing', { error: null, updatedAt: Date.now() });
		try {
			const stat = await fs.promises.stat(filePath);
			if (stat.size > maxFileBytes) throw new Error(`文件过大（上限 ${Math.round(maxFileBytes / 1048576)} MB）`);
			const buffer = await fs.promises.readFile(filePath);
			const { blocks, pageCount } = await extract({ ext: node.ext, buffer, filePath });
			const { text, lines } = renderDocument(blocks ?? []);
			const chunks = chunkDocument(lines);

			store.saveText(nodeId, text, Date.now());
			index.insertChunks({ nodeId, kbId: node.kbId, chunks });
			const vectorCount = await index.insertVectors({ nodeId, chunks });
			store.setDocStatus(nodeId, 'ready', {
				error: null,
				pageCount: pageCount ?? 0,
				chars: text.length,
				indexedAt: Date.now(),
				updatedAt: Date.now(),
			});
			logger?.info?.(`[knowledge-base] indexed ${node.name}: ${chunks.length} chunks, ${text.length} chars`
				+ `${vectorCount ? `, ${vectorCount} vectors` : ''}`);
			// Office 文档顺手把原版式预览也生成好（背景优先级，别抢占前台请求）
			if (previewer?.supports?.(node.ext) && previewer.available?.()) {
				previewer.ensure(node, { priority: 'background' })
					.catch((error) => logger?.warn?.(`[knowledge-base] preview prewarm failed for ${node.name}: ${error?.message || error}`));
			}
		} catch (error) {
			logger?.warn?.(`[knowledge-base] parse failed for ${node.name}: ${error instanceof Error ? error.message : String(error)}`);
			store.setDocStatus(nodeId, 'failed', { error: friendly(error), updatedAt: Date.now() });
		}
	}

	/** 图片：交给视觉模型描述成文字，再走和文档一样的索引流程。 */
	async function ingestImage(node, filePath) {
		const nodeId = node.id;
		if (!vision?.enabled) {
			// 没开图片理解：保持「可看」，但不假装索引过
			store.setDocStatus(nodeId, 'ready', {
				error: null, pageCount: 1, chars: 0, indexedAt: Date.now(), updatedAt: Date.now(),
			});
			return;
		}
		store.setDocStatus(nodeId, 'parsing', { error: null, updatedAt: Date.now() });
		try {
			const stat = await fs.promises.stat(filePath);
			if (stat.size > maxFileBytes) throw new Error(`文件过大（上限 ${Math.round(maxFileBytes / 1048576)} MB）`);
			const description = await describeImageFile(vision, filePath, node.ext);
			const blocks = [
				{ kind: 'heading', level: 1, text: node.name },
				...description.split('\n').map((line) => line.trim()).filter(Boolean)
					.map((text) => ({ kind: 'paragraph', text })),
			];
			const { text, lines } = renderDocument(blocks);
			const chunks = chunkDocument(lines);

			store.saveText(nodeId, text, Date.now());
			index.insertChunks({ nodeId, kbId: node.kbId, chunks });
			const vectorCount = await index.insertVectors({ nodeId, chunks });
			store.setDocStatus(nodeId, 'ready', {
				error: null,
				pageCount: 1,
				chars: text.length,
				indexedAt: Date.now(),
				updatedAt: Date.now(),
			});
			logger?.info?.(`[knowledge-base] described image ${node.name}: ${text.length} chars`
				+ `${vectorCount ? `, ${vectorCount} vectors` : ''}`);
		} catch (error) {
			logger?.warn?.(`[knowledge-base] image describe failed for ${node.name}: ${error instanceof Error ? error.message : String(error)}`);
			store.setDocStatus(nodeId, 'failed', { error: friendly(error), updatedAt: Date.now() });
		}
	}

	/**
	 * 媒体入库后自动配字幕：
	 *  1) 视频自带字幕轨 → ffmpeg 直接抽（零配置、零外发）；
	 *  2) 没有字幕轨但开了 ASR → 抽音轨转写（音频会发给模型服务）。
	 * 已有字幕就不覆盖，避免重跑索引把手工挂的字幕冲掉。
	 */
	async function autoCaption(node, filePath, info) {
		const current = store.getNode(node.id);
		const dir = path.dirname(filePath);
		if (current?.hasSubtitle) {
			// 重建索引会先清空 chunks：已有 VTT 必须重新灌回去，否则字幕索引就丢了。
			// 这一步纯粹读本地文件，不会再调 ASR，也不花钱。
			const existing = store.raw?.q?.('SELECT subtitle_path AS p FROM nodes WHERE id = ?').get(node.id)?.p
				|| path.join(dir, `${node.id}.subtitle.vtt`);
			try {
				const cues = parseSubtitles(await fs.promises.readFile(existing, 'utf8'), 'vtt');
				if (cues.length) {
					await applySubtitleToMedia(node, cues, existing);
					return { source: 'cached', cues: cues.length, chars: cues.reduce((n, cue) => n + cue.text.length, 0) };
				}
			} catch (error) {
				logger?.warn?.(`[knowledge-base] 重建字幕索引失败 ${node.name}: ${error instanceof Error ? error.message : String(error)}`);
			}
			return { source: 'existing' };
		}
		try {
			if (Number(info?.subtitleCount) > 0) {
				const srtPath = path.join(dir, `${node.id}.embedded.srt`);
				const ok = await media?.extractSubtitle?.({ filePath, outPath: srtPath }).catch(() => false);
				if (ok) {
					const cues = parseSubtitles(await fs.promises.readFile(srtPath, 'utf8'), 'srt');
					if (cues.length) {
						await applySubtitleToMedia(node, cues, path.join(dir, `${node.id}.subtitle.vtt`));
						try { fs.rmSync(srtPath, { force: true }); } catch { /* ignore */ }
						logger?.info?.(`[knowledge-base] 已抽内嵌字幕 ${node.name}：${cues.length} 条`);
						return { source: 'embedded', cues: cues.length, chars: cues.reduce((n, cue) => n + cue.text.length, 0) };
					}
				}
			}
			if (asr?.describe?.().usable) {
				store.setDocStatus(node.id, 'transcribing', { error: null, updatedAt: Date.now() });
				const result = await asr.transcribe({
					filePath,
					durationMs: info?.durationMs ?? 0,
					nodeId: node.id,
					onStep: (index, total) => logger?.info?.(`[knowledge-base] 转写 ${node.name}：${index}/${total}`),
				});
				if (result?.cues?.length) {
					await applySubtitleToMedia(node, result.cues, path.join(dir, `${node.id}.subtitle.vtt`));
					logger?.info?.(`[knowledge-base] ASR 完成 ${node.name}：${result.cues.length} 条`);
					return { source: 'asr', cues: result.cues.length, chars: result.cues.reduce((n, cue) => n + cue.text.length, 0) };
				}
			}
		} catch (error) {
			// 字幕是增值项：失败只记日志，不让整个视频变红
			const message = error instanceof Error ? error.message : String(error);
			logger?.warn?.(`[knowledge-base] 自动字幕失败 ${node.name}: ${message}`);
			return { source: 'none', error: message };
		}
		return { source: 'none' };
	}

	/** 把一批 cue 写到某个媒体文档上：保留非字幕 chunk，整批替换字幕 chunk，并落 WebVTT。 */
	async function applySubtitleToMedia(mediaDoc, cues, vttPath) {
		const existing = store.raw.q(`SELECT ord, heading, page, char_start AS charStart, char_end AS charEnd,
			start_ms AS startMs, end_ms AS endMs, text FROM chunks WHERE node_id = ? ORDER BY ord`).all(mediaDoc.id);
		const keep = existing.filter((chunk) => chunk.startMs === null || chunk.startMs === undefined);
		const subtitleChunks = cuesToChunks(cues);
		const merged = [
			...keep.map((chunk, index) => ({ ...chunk, ord: index })),
			...subtitleChunks.map((chunk, index) => ({ ...chunk, ord: keep.length + index })),
		];
		index.insertChunks({ nodeId: mediaDoc.id, kbId: mediaDoc.kbId, chunks: merged });
		await index.insertVectors({ nodeId: mediaDoc.id, chunks: merged });

		const target = vttPath || path.join(store.filesDir, `${mediaDoc.id}.subtitle.vtt`);
		await fs.promises.writeFile(target, cuesToVtt(cues), 'utf8');
		store.setSubtitlePath(mediaDoc.id, target);
		store.setDocStatus(mediaDoc.id, 'ready', {
			error: null,
			chars: store.getNode(mediaDoc.id)?.chars ?? 0,
			indexedAt: Date.now(),
			updatedAt: Date.now(),
		});
		return { cues: cues.length, chunks: merged.length };
	}

	/** 手工给某个媒体挂字幕（界面「导入字幕」走这里）。 */
	async function attachSubtitle({ docId, buffer, ext }) {
		const doc = store.getNode(docId);
		if (!doc) throw new Error('文档不存在');
		if (!mediaKindOf(doc.ext)) throw new Error('只能给视频或音频挂字幕');
		const cues = parseSubtitles(buffer.toString('utf8'), ext || 'srt');
		if (!cues.length) throw new Error('字幕里没有可解析的时间轴条目（确认是 SRT / VTT 格式）');
		return applySubtitleToMedia(doc, cues);
	}

	/** 去掉某个媒体的字幕（字幕 chunk 与 sidecar 一起清）。 */
	function detachSubtitle(docId) {
		const doc = store.getNode(docId);
		if (!doc) throw new Error('文档不存在');
		const row = store.raw.q(`SELECT subtitle_path AS subtitlePath FROM nodes WHERE id = ?`).get(docId);
		if (row?.subtitlePath) {
			try { fs.rmSync(row.subtitlePath, { force: true }); } catch { /* ignore */ }
		}
		store.raw.q(`UPDATE nodes SET subtitle_path = NULL WHERE id = ?`).run(docId);
		const keep = store.raw.q(`SELECT ord, heading, page, char_start AS charStart, char_end AS charEnd,
			start_ms AS startMs, end_ms AS endMs, text FROM chunks WHERE node_id = ? ORDER BY ord`).all(docId)
			.filter((chunk) => chunk.startMs === null || chunk.startMs === undefined);
		index.insertChunks({ nodeId: docId, kbId: doc.kbId, chunks: keep.map((chunk, index) => ({ ...chunk, ord: index })) });
		return { removed: true };
	}

	/**
	 * 字幕（srt / vtt）：
	 *  · 同名媒体存在 → 把 cue 压进媒体的 chunk（替换旧的），并转一份 WebVTT sidecar 给播放器；
	 *  · 否则当成独立文档，自己的 chunk 带时间轴。
	 */
	async function ingestSubtitle(node, filePath) {
		const nodeId = node.id;
		store.setDocStatus(nodeId, 'parsing', { error: null, updatedAt: Date.now() });
		try {
			const buffer = await fs.promises.readFile(filePath);
			const cues = parseSubtitles(buffer.toString('utf8'), node.ext);
			if (!cues.length) throw new Error('字幕里没有可解析的时间轴条目（确认是 SRT / VTT 格式）');

			// 找同名媒体：同一个库、优先同一个文件夹
			const baseName = String(node.name).replace(/\.[^.]+$/, '').trim().toLowerCase();
			const siblings = store.raw.q(`SELECT * FROM nodes WHERE kb_id = ? AND kind = 'doc' AND id <> ?`)
				.all(node.kbId, nodeId);
			const mediaDoc = siblings
				.filter((row) => mediaKindOf(row.ext))
				.map((row) => store.getNode(row.id))
				.filter((row) => String(row.name).replace(/\.[^.]+$/, '').trim().toLowerCase() === baseName)
				.sort((left, right) => {
					// 同一父目录优先
					const leftSame = left.parentId === node.parentId ? 0 : 1;
					const rightSame = right.parentId === node.parentId ? 0 : 1;
					return leftSame - rightSame;
				})[0];

			const chunks = cuesToChunks(cues);
			const text = cuesToText(cues);

			if (mediaDoc) {
				const applied = await applySubtitleToMedia(mediaDoc, cues);
				// 字幕文件本身不留在树里，避免重复条目
				store.setDocStatus(nodeId, 'ready', {
					error: null, pageCount: 0, chars: text.length, indexedAt: Date.now(), updatedAt: Date.now(),
				});
				logger?.info?.(`[knowledge-base] 字幕已挂到 ${mediaDoc.name}：${applied.cues} 条 / ${applied.chunks} chunks`);
				return;
			}

			store.saveText(nodeId, text, Date.now());
			index.insertChunks({ nodeId, kbId: node.kbId, chunks });
			const vectorCount = await index.insertVectors({ nodeId, chunks });
			store.setDocStatus(nodeId, 'ready', {
				error: null,
				pageCount: cues.length,
				chars: text.length,
				indexedAt: Date.now(),
				updatedAt: Date.now(),
			});
			logger?.info?.(`[knowledge-base] 字幕 ${node.name}：${cues.length} 条`
				+ `${vectorCount ? `, ${vectorCount} vectors` : ''}`);
		} catch (error) {
			logger?.warn?.(`[knowledge-base] subtitle ingest failed for ${node.name}: ${error instanceof Error ? error.message : String(error)}`);
			store.setDocStatus(nodeId, 'failed', { error: friendly(error), updatedAt: Date.now() });
		}
	}

	/**
	 * 视频 / 音频：没有文字层，索引的是「可读的元数据 + 文件名」。
	 * 解析顺序：探测 → 抽封面 → 需要时转码 → 元数据入索引。
	 */
	async function ingestMedia(node, filePath) {
		const nodeId = node.id;
		const kind = mediaKindOf(node.ext);
		const ext = String(node.ext || '').toLowerCase();
		const dir = path.dirname(filePath);
		const posterPath = path.join(dir, `${nodeId}.poster.jpg`);
		const playPath = path.join(dir, `${nodeId}.play.${kind === 'audio' ? 'm4a' : 'mp4'}`);
		const direct = canPlayDirect(ext, kind);

		store.setDocStatus(nodeId, 'parsing', { error: null, updatedAt: Date.now() });
		try {
			const info = media?.available?.() ? await media.probe(filePath) : null;

			// 封面：视频抽第 3 秒（短片取 10%），音频取内嵌封面
			let hasPoster = false;
			if (info && media) {
				if (kind === 'video') {
					const atSec = info.durationMs > 0 ? Math.min(3, Math.max(0.5, info.durationMs / 1000 * 0.1)) : 1;
					hasPoster = await media.posterFromVideo({ filePath, outPath: posterPath, atSec }).catch(() => false);
				} else {
					hasPoster = await media.posterFromAudio({ filePath, outPath: posterPath }).catch(() => false);
				}
			}

			// 浏览器直接能放的容器不转码；不能放的必须转，没 ffmpeg 就明确报错
			if (!direct) {
				if (!media?.available?.()) {
					throw new Error(`这个格式（.${ext}）需要 ffmpeg 转码才能播放，装上 ffmpeg 后点「重新索引」`);
				}
				store.setDocStatus(nodeId, 'transcoding', { error: null, updatedAt: Date.now() });
				await media.transcode({ filePath, outPath: playPath, kind });
			}

			// 元数据 → 可检索的文本
			const parts = [];
			parts.push(kind === 'video' ? `视频 · ${formatDuration(info?.durationMs ?? 0)}` : `音频 · ${formatDuration(info?.durationMs ?? 0)}`);
			if (kind === 'video' && info?.width && info?.height) parts.push(`${info.width}×${info.height}`);
			if (info?.codec) parts.push(info.codec);
			if (kind === 'audio') {
				if (info?.sampleRate) parts.push(`${(info.sampleRate / 1000).toFixed(1)}kHz`);
				if (info?.channels) parts.push(info.channels === 1 ? '单声道' : info.channels === 2 ? '立体声' : `${info.channels} 声道`);
			}
			const stat = await fs.promises.stat(filePath).catch(() => null);
			if (stat) parts.push(`${(stat.size / 1048576).toFixed(1)} MB`);
			if (!direct) parts.push(`已转码为 ${kind === 'audio' ? 'm4a' : 'mp4'}`);


			const blocks = [
				{ kind: 'heading', level: 1, text: node.name },
				{ kind: 'paragraph', text: parts.join(' · ') },
				{ kind: 'paragraph', text: `文件名：${node.name}` },
				{ kind: 'paragraph', text: `格式：${ext}${info?.formatName ? `（${info.formatName.split(',')[0]}）` : ''}` },
			];
			const { text, lines } = renderDocument(blocks);
			const chunks = chunkDocument(lines);

			store.setMediaInfo(nodeId, {
				kind,
				durationMs: info?.durationMs ?? 0,
				width: info?.width ?? 0,
				height: info?.height ?? 0,
				posterPath: hasPoster ? posterPath : null,
				playPath: direct ? null : playPath,
			});
			store.saveText(nodeId, text, Date.now());
			index.insertChunks({ nodeId, kbId: node.kbId, chunks });
			const vectorCount = await index.insertVectors({ nodeId, chunks });

			// 元数据索引写完之后再配字幕（applySubtitleToMedia 会保留这些块并追加字幕块）
			const caption = await autoCaption(node, filePath, info);

			store.setDocStatus(nodeId, 'ready', {
				error: caption?.error ? `自动字幕失败：${String(caption.error).slice(0, 200)}` : null,
				pageCount: 1,
				chars: text.length + (caption?.chars || 0),
				indexedAt: Date.now(),
				updatedAt: Date.now(),
			});
			logger?.info?.(`[knowledge-base] indexed ${kind} ${node.name}: ${formatDuration(info?.durationMs ?? 0)}`
				+ `${vectorCount ? `, ${vectorCount} vectors` : ''}`);
		} catch (error) {
			logger?.warn?.(`[knowledge-base] media ingest failed for ${node.name}: ${error instanceof Error ? error.message : String(error)}`);
			// 转码失败留下的半成品要清掉，不然界面上会出现一个 0 字节的「可播文件」
			try { fs.rmSync(playPath, { force: true }); } catch { /* ignore */ }
			store.setDocStatus(nodeId, 'failed', { error: friendly(error), updatedAt: Date.now() });
		}
	}

	/** 启动时把上次没跑完的任务捡回来。 */
	function recover() {
		const rows = store.raw.q(`SELECT id FROM nodes WHERE kind = 'doc' AND status IN ('pending', 'parsing', 'transcoding', 'transcribing')`).all();
		for (const row of rows) {
			store.setDocStatus(row.id, 'pending', { error: null, updatedAt: Date.now() });
			enqueue(row.id);
		}
		return rows.length;
	}

	function reindexAll() {
		const rows = store.raw.q(`SELECT id FROM nodes WHERE kind = 'doc'`).all();
		index.resetAll();
		for (const row of rows) {
			store.setDocStatus(row.id, 'pending', { error: null, updatedAt: Date.now() });
			enqueue(row.id);
		}
		return rows.length;
	}

	/** 队列现状，给界面显示进度用。 */
	function pendingInfo() {
		return { queued: queue.length, active, concurrency };
	}

	return { enqueue, ingest, recover, reindexAll, concurrency, pendingInfo, attachSubtitle, detachSubtitle };
}
