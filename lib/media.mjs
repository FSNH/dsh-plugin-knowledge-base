// ============================================================================
// 媒体文件（视频 / 音频）：用本机 ffmpeg/ffprobe 做探测、封面、转码。
//
// 设计原则：
//  · ffmpeg 不是硬依赖 —— 没有它时仍能播放 mp4/webm/mp3/m4a，只是没有时长/封面，
//    其它容器格式明确报「缺 ffmpeg」，不要静默失败。
//  · 所有子进程都带超时，转码失败要能回滚半成品。
//  · 浏览器能直接播的格式不转码（省 CPU、省磁盘）。
// ============================================================================
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';

/** 浏览器 <video> 直接能放的原生容器。 */
const DIRECT_VIDEO = new Set(['mp4', 'm4v', 'webm']);
/** 浏览器 <audio> 直接能放的原生容器。 */
const DIRECT_AUDIO = new Set(['mp3', 'm4a', 'aac', 'wav', 'flac', 'ogg', 'oga', 'opus']);

const PROBE_TIMEOUT_MS = 30_000;
const POSTER_TIMEOUT_MS = 60_000;
const TRANSCODE_TIMEOUT_MS = 30 * 60_000;

function run(file, args, { timeout = PROBE_TIMEOUT_MS } = {}) {
	return new Promise((resolve, reject) => {
		execFile(file, args, { timeout, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
			if (error) {
				const killed = error.killed || /timed out/i.test(String(error.message));
				const reason = killed ? '命令超时' : String(stderr || error.message || '').trim().split('\n').slice(-2).join(' ');
				reject(new Error(reason || '命令执行失败'));
				return;
			}
			resolve(stdout);
		});
	});
}

function exists(file) {
	try {
		return Boolean(file) && fs.statSync(file).isFile();
	} catch {
		return false;
	}
}

/** 在常见位置找一个可执行文件（Windows 上 ffmpeg 经常装在 WinGet 目录里）。 */
function locate(name, override) {
	if (override && exists(override)) return override;
	const envKey = name === 'ffmpeg' ? 'FFMPEG_PATH' : 'FFPROBE_PATH';
	const fromEnv = process.env[envKey];
	if (fromEnv && exists(fromEnv)) return fromEnv;

	const ext = process.platform === 'win32' ? '.exe' : '';
	const candidates = [];
	if (process.platform === 'win32') {
		const localAppData = process.env.LOCALAPPDATA || '';
		const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
		candidates.push(
			`C:\\ffmpeg\\bin\\${name}${ext}`,
			path.join(programFiles, 'ffmpeg', 'bin', `${name}${ext}`),
			path.join(localAppData, 'Microsoft', 'WinGet', 'Links', `${name}${ext}`),
		);
		const wingetRoot = path.join(localAppData, 'Microsoft', 'WinGet', 'Packages');
		try {
			for (const entry of fs.readdirSync(wingetRoot)) {
				if (!/ffmpeg/i.test(entry)) continue;
				const base = path.join(wingetRoot, entry);
				for (const sub of fs.readdirSync(base)) {
					candidates.push(path.join(base, sub, 'bin', `${name}${ext}`));
				}
			}
		} catch { /* 没有 WinGet 目录就算了 */ }
	} else {
		candidates.push(`/usr/bin/${name}`, `/usr/local/bin/${name}`, `/opt/homebrew/bin/${name}`);
	}
	for (const candidate of candidates) {
		if (exists(candidate)) return candidate;
	}
	return '';
}

export function createMediaToolkit({ config, logger } = {}) {
	let cached = null;

	function resolve() {
		if (cached) return cached;
		const ffmpeg = locate('ffmpeg', config?.ffmpegPath);
		const ffprobe = locate('ffprobe', config?.ffprobePath);
		cached = { ffmpeg, ffprobe, available: Boolean(ffmpeg && ffprobe) };
		if (!cached.available) {
			logger?.info?.('[knowledge-base] ffmpeg/ffprobe 未找到：视频音频只能播放原生格式，且没有时长/封面');
		}
		return cached;
	}

	return {
		/** 探测结果，给设置页/能力上报用。 */
		describe() {
			const { ffmpeg, ffprobe, available } = resolve();
			return { available, ffmpeg, ffprobe };
		},
		available() {
			return resolve().available;
		},
		/** 重新探测（设置页改路径后调用）。 */
		refresh() {
			cached = null;
			return this.describe();
		},

		/** ffprobe 元数据；没有 ffprobe 返回 null。 */
		async probe(filePath) {
			const { ffprobe, available } = resolve();
			if (!available) return null;
			const stdout = await run(ffprobe, [
				'-v', 'error',
				'-print_format', 'json',
				'-show_format', '-show_streams',
				filePath,
			]);
			let parsed;
			try {
				parsed = JSON.parse(stdout);
			} catch {
				throw new Error('ffprobe 输出无法解析');
			}
			const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
			const video = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
			const audio = streams.find((s) => s.codec_type === 'audio');
			const subtitleStreams = streams.filter((s) => s.codec_type === 'subtitle');
			const format = parsed.format ?? {};
			const durationSec = Number(format.duration ?? video?.duration ?? audio?.duration ?? 0);
			return {
				durationMs: Number.isFinite(durationSec) && durationSec > 0 ? Math.round(durationSec * 1000) : 0,
				width: Number(video?.width) || 0,
				height: Number(video?.height) || 0,
				codec: String(video?.codec_name ?? ''),
				fps: Number(video?.avg_frame_rate?.split?.('/')?.[0]) > 0 && Number(video?.avg_frame_rate?.split?.('/')?.[1]) > 0
					? Math.round((Number(video.avg_frame_rate.split('/')[0]) / Number(video.avg_frame_rate.split('/')[1])) * 100) / 100
					: 0,
				audioCodec: String(audio?.codec_name ?? ''),
				sampleRate: Number(audio?.sample_rate) || 0,
				channels: Number(audio?.channels) || 0,
				bitrate: Number(format.bit_rate) || 0,
				formatName: String(format.format_name ?? ''),
				hasCover: streams.some((s) => s.codec_type === 'video' && s.disposition?.attached_pic),
				subtitleCount: subtitleStreams.length,
				subtitleLang: subtitleStreams[0]?.tags?.language ?? '',
			};
		},

		/** 视频：抽一帧当封面。 */
		async posterFromVideo({ filePath, outPath, atSec = 3 }) {
			const { ffmpeg, available } = resolve();
			if (!available) return false;
			await run(ffmpeg, [
				'-y', '-ss', String(Math.max(0, atSec)), '-i', filePath,
				'-frames:v', '1', '-vf', 'scale=720:-2',
				'-q:v', '3', outPath,
			], { timeout: POSTER_TIMEOUT_MS });
			return exists(outPath);
		},

		/** 音频：取内嵌封面（ID3 APIC / m4a covr）；没有就返回 false。 */
		async posterFromAudio({ filePath, outPath }) {
			const { ffmpeg, available } = resolve();
			if (!available) return false;
			try {
				await run(ffmpeg, [
					'-y', '-i', filePath,
					'-map', '0:v:0', '-frames:v', '1',
					'-vf', 'scale=640:-2',
					'-q:v', '3', outPath,
				], { timeout: POSTER_TIMEOUT_MS });
			} catch {
				return false;
			}
			return exists(outPath);
		},

		/** 抽内嵌字幕轨（mp4 的 mov_text、mkv 的 srt 都支持）→ SRT。 */
		async extractSubtitle({ filePath, outPath, index = 0 }) {
			const { ffmpeg, available } = resolve();
			if (!available) return false;
			try {
				await run(ffmpeg, ['-y', '-i', filePath, '-map', `0:s:${index}`, outPath], { timeout: POSTER_TIMEOUT_MS });
			} catch {
				return false;
			}
			return exists(outPath);
		},

		/** 抽音轨成低码率单声道 mp3（ASR 上传用，越小越快）。 */
		async extractAudio({ filePath, outPath }) {
			const { ffmpeg, available } = resolve();
			if (!available) throw new Error('缺 ffmpeg：抽不出音轨');
			await run(ffmpeg, [
				'-y', '-i', filePath, '-vn', '-ac', '1', '-ar', '16000',
				'-c:a', 'libmp3lame', '-b:a', '64k', outPath,
			], { timeout: TRANSCODE_TIMEOUT_MS });
			return exists(outPath);
		},

		/** 从音频里切一段出来（长音频按 8 分钟切块送 ASR）。 */
		async sliceAudio({ filePath, outPath, startSec, durationSec }) {
			const { ffmpeg, available } = resolve();
			if (!available) throw new Error('缺 ffmpeg：切不了音频');
			await run(ffmpeg, [
				'-y', '-ss', String(startSec), '-t', String(durationSec), '-i', filePath,
				'-ac', '1', '-c:a', 'libmp3lame', '-b:a', '64k', outPath,
			], { timeout: TRANSCODE_TIMEOUT_MS });
			return exists(outPath);
		},

		/** 转码成浏览器能放的格式：视频→mp4(H.264/AAC)，音频→m4a(AAC)。 */
		async transcode({ filePath, outPath, kind, onProgress }) {
			const { ffmpeg, available } = resolve();
			if (!available) throw new Error('缺 ffmpeg：这个格式没法转码，装了 ffmpeg 再试');
			if (kind === 'audio') {
				await run(ffmpeg, [
					'-y', '-i', filePath, '-vn',
					'-c:a', 'aac', '-b:a', '160k', '-ar', '44100',
					outPath,
				], { timeout: TRANSCODE_TIMEOUT_MS });
			} else {
				onProgress?.('transcoding');
				await run(ffmpeg, [
					'-y', '-i', filePath,
					'-map', '0:v:0', '-map', '0:a?',
					'-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
					'-pix_fmt', 'yuv420p',
					'-c:a', 'aac', '-b:a', '128k',
					'-movflags', '+faststart',
					outPath,
				], { timeout: TRANSCODE_TIMEOUT_MS });
			}
			if (!exists(outPath)) throw new Error('转码没有产出文件');
			return outPath;
		},
	};
}

/** 这个容器浏览器能不能直接放。 */
export function canPlayDirect(ext, kind) {
	const key = String(ext || '').toLowerCase();
	return kind === 'audio' ? DIRECT_AUDIO.has(key) : DIRECT_VIDEO.has(key);
}

/** 人类可读的时长：1 小时 3 分 → 「1:03:20」/「12:05」。 */
export function formatDuration(durationMs) {
	const total = Math.max(0, Math.round(Number(durationMs) / 1000));
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = total % 60;
	const pad = (n) => String(n).padStart(2, '0');
	return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}
