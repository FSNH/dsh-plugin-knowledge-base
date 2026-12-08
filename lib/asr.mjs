// ============================================================================
// 语音转文字（ASR）：OpenAI 兼容的 /audio/transcriptions。
//
// 设计要点：
//  · 只在「没内嵌字幕 + 用户开了 ASR」时才跑；默认关，因为音频会离开本机。
//  · 单文件接口通常限 25 MB，所以先转成低码率 mp3，再按 8 分钟切段，最后把
//    每段的时间戳加上偏移量拼起来。
//  · 有的服务商只回纯文本（没有 segments），这时按段时长均分估时间轴，
//    标点不会丢，但定位只能是「大致在那一段」。
// ============================================================================
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const REQUEST_TIMEOUT_MS = 180_000;
const MAX_UPLOAD_BYTES = 24 * 1024 * 1024;
// 千问：base64 后要卡 10 MB 原始音频；字节：单请求也别超过这个量
const MAX_QWEN_BYTES = 9 * 1024 * 1024;
const MAX_VOLC_BYTES = 20 * 1024 * 1024;

function clean(value) {
	return typeof value === 'string' ? value.trim() : '';
}

function textToCues(text, offsetMs, durationMs) {
	const cleaned = String(text || '').replace(/\s+/g, ' ').trim();
	if (!cleaned) return [];
	const sentences = cleaned.split(/(?<=[。！？!?；;])\s*/).map((item) => item.trim()).filter(Boolean);
	const totalChars = sentences.reduce((sum, item) => sum + item.length, 0) || 1;
	const span = Math.max(500, Number(durationMs) || 0);
	let walked = 0;
	const cues = [];
	for (const sentence of sentences) {
		const start = offsetMs + Math.round((walked / totalChars) * span);
		walked += sentence.length;
		const end = offsetMs + Math.round((walked / totalChars) * span);
		cues.push({ startMs: start, endMs: Math.max(end, start + 300), text: sentence });
	}
	return cues;
}

async function fileToDataUri(filePath, mime = 'audio/mpeg') {
	const buffer = await fs.promises.readFile(filePath);
	return `data:${mime};base64,${buffer.toString('base64')}`;
}

// 一次请求：按 provider 分派（openai / qwen / volc）。
async function dispatch(options, { provider, ...rest }) {
	if (provider === 'qwen') return callQwen(options, rest);
	if (provider === 'volc') return callVolc(options, rest);
	return callOpenai(options, rest);
}

/** OpenAI 兼容：/audio/transcriptions，要 verbose_json 拿 segments。 */
async function callOpenai({ filePath, offsetMs, durationMs, language }, now) {
	if (!now.baseUrl || !now.model) throw new Error('ASR 没配置完整（需要 baseUrl + model）');
	if (!now.apiKey) throw new Error('ASR 缺少 API Key');
	const buffer = await fs.promises.readFile(filePath);
	if (buffer.length > MAX_UPLOAD_BYTES) throw new Error(`这一段音频超过 ${Math.round(MAX_UPLOAD_BYTES / 1048576)} MB，切分失败`);
	const form = new FormData();
	form.append('file', new Blob([buffer], { type: 'audio/mpeg' }), path.basename(filePath));
	form.append('model', now.model);
	form.append('response_format', 'verbose_json');
	if (language) form.append('language', language);

	const response = await fetch(`${now.baseUrl}/audio/transcriptions`, {
		method: 'POST',
		headers: { authorization: `Bearer ${now.apiKey}` },
		body: form,
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
	});
	if (!response.ok) {
		const detail = await response.text().catch(() => '');
		throw new Error(`ASR 接口返回 HTTP ${response.status}${detail ? `：${detail.slice(0, 200)}` : ''}`);
	}
	const body = await response.json().catch(() => null);
	if (!body) throw new Error('ASR 接口没有返回 JSON');
	const cues = [];
	if (Array.isArray(body.segments) && body.segments.length) {
		for (const segment of body.segments) {
			const text = clean(segment.text);
			if (!text) continue;
			const start = Number(segment.start);
			const end = Number(segment.end);
			cues.push({
				startMs: offsetMs + (Number.isFinite(start) ? Math.round(start * 1000) : 0),
				endMs: offsetMs + (Number.isFinite(end) ? Math.round(end * 1000) : 0),
				text,
			});
		}
	} else {
		cues.push(...textToCues(clean(body.text), offsetMs, durationMs));
	}
	return cues;
}

/**
 * 阿里云百炼 · 千问 ASR（qwen3-asr-flash）
 * 走 OpenAI 兼容的 /chat/completions，音频放 input_audio（base64 Data URI）；
 * 只回整段文本，没有逐句时间戳 → 按句字数比例估算。
 */
async function callQwen({ filePath, offsetMs, durationMs, language }, now) {
	if (!now.baseUrl || !now.model) throw new Error('千问 ASR 没配置完整（需要 baseUrl + model）');
	if (!now.apiKey) throw new Error('千问 ASR 缺少 API Key（百炼的 Key）');
	const stat = await fs.promises.stat(filePath).catch(() => null);
	if (stat && stat.size > MAX_QWEN_BYTES) {
		throw new Error(`这一段音频超过 ${Math.round(MAX_QWEN_BYTES / 1048576)} MB（千问上限），切分失败`);
	}
	const dataUri = await fileToDataUri(filePath, 'audio/mpeg');
	const response = await fetch(`${now.baseUrl}/chat/completions`, {
		method: 'POST',
		headers: { authorization: `Bearer ${now.apiKey}`, 'content-type': 'application/json' },
		body: JSON.stringify({
			model: now.model,
			messages: [{
				role: 'user',
				content: [{ type: 'input_audio', input_audio: { data: dataUri } }],
			}],
			stream: false,
			asr_options: { enable_itn: true, ...(language ? { language } : {}) },
		}),
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
	});
	if (!response.ok) {
		const detail = await response.text().catch(() => '');
		throw new Error(`千问 ASR 返回 HTTP ${response.status}${detail ? `：${detail.slice(0, 200)}` : ''}`);
	}
	const body = await response.json().catch(() => null);
	if (!body) throw new Error('千问 ASR 没有返回 JSON');
	const content = body?.choices?.[0]?.message?.content;
	// 兼容两种形状：字符串 / [{ text }]
	let text = '';
	if (typeof content === 'string') text = content;
	else if (Array.isArray(content)) text = content.map((item) => item?.text ?? '').join('');
	if (!text) throw new Error('千问 ASR 没有返回文字（检查模型名是否为 qwen3-asr-flash）');
	return textToCues(text, offsetMs, durationMs);
}

/**
 * 字节 · 豆包语音（火山引擎）录音文件识别极速版
 *   POST {baseUrl}/api/v3/auc/bigmodel/recognize/flash
 *   Key 形如 "appid:token"（界面上按这个格式填）
 *   返回 utterances，带 start_time / end_time（毫秒）→ 时间轴精确
 */
async function callVolc({ filePath, offsetMs, durationMs, language }, now) {
	if (!now.baseUrl) throw new Error('字节 ASR 缺少接口地址');
	if (!now.apiKey || !now.apiKey.includes(':')) throw new Error('字节 ASR 的 Key 要按「appid:token」格式填');
	const [appId, token] = now.apiKey.split(':').map((item) => item.trim());
	if (!appId || !token) throw new Error('字节 ASR 的 appid / token 不完整');
	const resourceId = now.model || 'volc.bigasr.auc_turbo';
	const buffer = await fs.promises.readFile(filePath);
	if (buffer.length > MAX_VOLC_BYTES) {
		throw new Error(`这一段音频超过 ${Math.round(MAX_VOLC_BYTES / 1048576)} MB（字节上限），切分失败`);
	}
	const response = await fetch(`${now.baseUrl}/api/v3/auc/bigmodel/recognize/flash`, {
		method: 'POST',
		headers: {
			'content-type': 'application/json',
			'x-api-app-key': appId,
			'x-api-access-key': token,
			'x-api-resource-id': resourceId,
			'x-api-request-id': randomUUID(),
			'x-api-sequence': '-1',
		},
		body: JSON.stringify({
			user: { uid: 'dsh-kb' },
			audio: { format: 'mp3', data: buffer.toString('base64') },
			request: {
				model_name: 'bigmodel',
				enable_itn: true,
				show_utterances: true,
				...(language ? { language } : {}),
			},
		}),
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
	});
	const body = await response.json().catch(() => null);
	if (!response.ok) {
		const message = body?.message || body?.error || '';
		throw new Error(`字节 ASR 返回 HTTP ${response.status}${message ? `：${String(message).slice(0, 200)}` : ''}`);
	}
	if (!body) throw new Error('字节 ASR 没有返回 JSON');
	const result = body.result ?? body.data?.result ?? body;
	const utterances = Array.isArray(result?.utterances) ? result.utterances : [];
	const cues = [];
	for (const item of utterances) {
		const text = clean(item.text);
		if (!text) continue;
		const start = Number(item.start_time ?? item.startTime ?? 0);
		const end = Number(item.end_time ?? item.endTime ?? start + 1000);
		cues.push({ startMs: offsetMs + Math.max(0, start), endMs: offsetMs + Math.max(start + 200, end), text });
	}
	if (cues.length) return cues;
	const text = clean(result?.text ?? body.text ?? '');
	if (!text) throw new Error('字节 ASR 没有返回文字（检查 appid / token / resource id）');
	return textToCues(text, offsetMs, durationMs);
}

export function createAsrClient({ resolve, logger, media }) {
	let cached = null;

	function current() {
		if (cached) return cached;
		const raw = typeof resolve === 'function' ? resolve() : {};
		cached = {
			provider: clean(raw.provider) || 'openai',
			enabled: Boolean(raw.enabled),
			baseUrl: clean(raw.baseUrl).replace(/\/+$/, ''),
			model: clean(raw.model),
			apiKey: clean(raw.apiKey),
			language: clean(raw.language) || 'zh',
		};
		return cached;
	}

	function describe() {
		const now = current();
		return {
			provider: now.provider,
			enabled: now.enabled,
			usable: now.enabled && Boolean(now.baseUrl) && Boolean(now.model) && Boolean(now.apiKey),
			baseUrl: now.baseUrl,
			model: now.model,
			hasKey: Boolean(now.apiKey),
		};
	}

	/** 按 provider 分派到对应实现。 */
	async function callOnce(options) {
		return dispatch(options, current());
	}

	async function withRetry(options) {
		try {
			return await callOnce(options);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (/HTTP 4\d\d/.test(message)) throw error;
			logger?.warn?.(`[knowledge-base] ASR 首次失败，重试一次：${message.slice(0, 160)}`);
			return callOnce(options);
		}
	}

	/**
	 * 整段媒体转写。返回 { cues, segments }。
	 * 长音频先转成低码率 mp3 再切段，避免超过接口体积上限。
	 */
	async function transcribe({ filePath, durationMs, nodeId, onStep }) {
		if (!media?.available?.()) throw new Error('缺 ffmpeg：转写前需要抽音轨');
		const workDir = path.join(path.dirname(filePath), `asr-${nodeId}`);
		fs.mkdirSync(workDir, { recursive: true });
		const language = current().language;
		try {
			const audioPath = path.join(workDir, 'audio.mp3');
			// 64 kbps 单声道 mp3：每小时约 28 MB，配合 8 分钟切段足够
			await media.extractAudio({ filePath, outPath: audioPath });
			const totalMs = Number(durationMs) > 0 ? Number(durationMs) : 0;
			const segmentSec = 8 * 60;
			const stat = fs.statSync(audioPath);
			const pieces = [];
			if (stat.size <= MAX_UPLOAD_BYTES) {
				pieces.push({ path: audioPath, offsetMs: 0, durationMs: totalMs });
			} else {
				const count = Math.ceil((totalMs || stat.size * 128 / 64 / 1000) / (segmentSec * 1000));
				for (let index = 0; index < count; index += 1) {
					const outPath = path.join(workDir, `part-${String(index).padStart(3, '0')}.mp3`);
					// eslint-disable-next-line no-await-in-loop
					await media.sliceAudio({ filePath: audioPath, outPath, startSec: index * segmentSec, durationSec: segmentSec });
					pieces.push({ path: outPath, offsetMs: index * segmentSec * 1000, durationMs: segmentSec * 1000 });
				}
			}
			const cues = [];
			for (let index = 0; index < pieces.length; index += 1) {
				const piece = pieces[index];
				onStep?.(index + 1, pieces.length);
				// eslint-disable-next-line no-await-in-loop
				const part = await withRetry({
					filePath: piece.path,
					offsetMs: piece.offsetMs,
					durationMs: piece.durationMs,
					language,
				});
				cues.push(...part);
			}
			return { cues, segments: pieces.length };
		} finally {
			try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* ignore */ }
		}
	}

	return { describe, transcribe, refresh() { cached = null; return describe(); } };
}

/** 供设置页「测试一下」用：用一小段静音 wav 探接口。 */
export async function testAsr({ provider = 'openai', baseUrl, model, apiKey, language = 'zh' }) {
	if (!baseUrl || !model || !apiKey) return { ok: false, error: '地址 / 模型 / Key 没填全' };
	// 0.3 秒静音 wav：足够验证鉴权和路由
	const header = Buffer.alloc(44);
	header.write('RIFF', 0); header.writeUInt32LE(36 + 1600, 4); header.write('WAVE', 8);
	header.write('fmt ', 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20);
	header.writeUInt16LE(1, 22); header.writeUInt32LE(8000, 24); header.writeUInt32LE(16000, 28);
	header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34); header.write('data', 36);
	header.writeUInt32LE(1600, 40);
	const wav = Buffer.concat([header, Buffer.alloc(1600)]);
	const base = String(baseUrl).replace(/\/+$/, '');

	try {
		if (provider === 'qwen') {
			const response = await fetch(`${base}/chat/completions`, {
				method: 'POST',
				headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
				body: JSON.stringify({
					model,
					messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: `data:audio/wav;base64,${wav.toString('base64')}` } }] }],
					stream: false,
					asr_options: { enable_itn: true, ...(language ? { language } : {}) },
				}),
				signal: AbortSignal.timeout(60_000),
			});
			if (!response.ok) {
				const detail = await response.text().catch(() => '');
				return { ok: false, error: `HTTP ${response.status}${detail ? `：${detail.slice(0, 200)}` : ''}` };
			}
			return { ok: true };
		}

		if (provider === 'volc') {
			if (!apiKey.includes(':')) return { ok: false, error: 'Key 要按「appid:token」格式填' };
			const [appId, token] = apiKey.split(':');
			const response = await fetch(`${base}/api/v3/auc/bigmodel/recognize/flash`, {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					'x-api-app-key': appId.trim(),
					'x-api-access-key': token.trim(),
					'x-api-resource-id': model,
					'x-api-request-id': randomUUID(),
					'x-api-sequence': '-1',
				},
				body: JSON.stringify({
					user: { uid: 'dsh-kb' },
					audio: { format: 'wav', data: wav.toString('base64') },
					request: { model_name: 'bigmodel', enable_itn: true, show_utterances: true },
				}),
				signal: AbortSignal.timeout(60_000),
			});
			if (!response.ok) {
				const detail = await response.text().catch(() => '');
				return { ok: false, error: `HTTP ${response.status}${detail ? `：${detail.slice(0, 200)}` : ''}` };
			}
			return { ok: true };
		}

		const form = new FormData();
		form.append('file', new Blob([wav], { type: 'audio/wav' }), 'probe.wav');
		form.append('model', model);
		form.append('response_format', 'json');
		if (language) form.append('language', language);
		const response = await fetch(`${base}/audio/transcriptions`, {
			method: 'POST',
			headers: { authorization: `Bearer ${apiKey}` },
			body: form,
			signal: AbortSignal.timeout(60_000),
		});
		if (!response.ok) {
			const detail = await response.text().catch(() => '');
			return { ok: false, error: `HTTP ${response.status}${detail ? `：${detail.slice(0, 200)}` : ''}` };
		}
		return { ok: true };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message.slice(0, 200) : String(error) };
	}
}
