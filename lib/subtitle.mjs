// ============================================================================
// 字幕：SRT / WebVTT 解析 → 带时间轴的 cue，再压成可检索的 chunk。
//
// 两种用法：
//  1. 独立字幕文件：自己成一个文档，能搜、能读；
//  2. 同名媒体已存在：把 cue 压进媒体的 chunk（替换旧的），检索命中就能跳到那一刻，
//     同时把字幕转成 WebVTT 存成 sidecar，播放器用 <track> 直接显示。
// ============================================================================

/** "00:01:23,456" / "01:23.456" / "1:23" → 毫秒。 */
export function parseTimestamp(text) {
	const raw = String(text ?? '').trim().replace(',', '.');
	const match = /^(?:(\d+):)?(\d{1,2}):(\d{1,2})(?:\.(\d{1,3}))?$/.exec(raw);
	if (!match) return null;
	const hours = match[1] ? Number(match[1]) : 0;
	const minutes = Number(match[2]);
	const seconds = Number(match[3]);
	const ms = match[4] ? Number(match[4].padEnd(3, '0')) : 0;
	if (minutes > 59 || seconds > 59) return null;
	return ((hours * 60 + minutes) * 60 + seconds) * 1000 + ms;
}

/** 毫秒 → "00:01:23,456"（SRT）或 "00:01:23.456"（VTT）。 */
export function formatTimestamp(ms, { vtt = false } = {}) {
	const total = Math.max(0, Math.round(Number(ms) || 0));
	const h = Math.floor(total / 3600000);
	const m = Math.floor((total % 3600000) / 60000);
	const s = Math.floor((total % 60000) / 1000);
	const milli = total % 1000;
	const pad = (n, width = 2) => String(n).padStart(width, '0');
	return `${pad(h)}:${pad(m)}:${pad(s)}${vtt ? '.' : ','}${pad(milli, 3)}`;
}

/**
 * 解析字幕文本。SRT 和 VTT 结构接近，用同一套状态机：
 * 空行分隔块，块内第二行是 "-->" 时间行，其余都是正文。
 */
export function parseSubtitles(text, ext = 'srt') {
	const content = String(text ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
	const lines = content.split('\n');
	const cues = [];
	let current = null;
	const isVtt = String(ext).toLowerCase() === 'vtt';

	for (let index = 0; index < lines.length; index += 1) {
		const line = lines[index];
		if (isVtt && /^WEBVTT/i.test(line)) continue;
		if (isVtt && /^(NOTE|STYLE|REGION)\b/.test(line)) {
			// 跳过 NOTE/STYLE/REGION 块
			while (index + 1 < lines.length && lines[index + 1].trim() !== '') index += 1;
			continue;
		}
		if (/-->/.test(line)) {
			const [left, right] = line.split('-->');
			const startMs = parseTimestamp(left);
			const endMs = parseTimestamp(String(right).trim().split(/\s+/)[0]);
			if (startMs === null) continue;
			current = { startMs, endMs: endMs ?? startMs, text: [] };
			continue;
		}
		if (line.trim() === '') {
			if (current && current.text.length) {
				cues.push({ ...current, text: current.text.join(' ').replace(/\s+/g, ' ').trim() });
				current = null;
			} else {
				current = null;
			}
			continue;
		}
		if (!current) continue;
		// 纯数字行是序号，跳过
		if (/^\d+$/.test(line.trim()) && current.text.length === 0) continue;
		current.text.push(line.trim());
	}
	if (current && current.text.length) {
		cues.push({ ...current, text: current.text.join(' ').replace(/\s+/g, ' ').trim() });
	}
	return cues.filter((cue) => cue.text);
}

/**
 * cue → 检索用的 chunk。相邻 cue 合并到 ~60 秒或 ~400 字，
 * 时间范围取首尾，保证「命中这段话 → 跳到它开始的位置」。
 */
export function cuesToChunks(cues, { maxMs = 60_000, maxChars = 400 } = {}) {
	const chunks = [];
	let bucket = null;
	let ord = 0;
	const flush = () => {
		if (!bucket || !bucket.lines.length) return;
		const text = bucket.lines.join(' ');
		chunks.push({
			ord: ord++,
			heading: formatTimestamp(bucket.startMs),
			page: null,
			charStart: bucket.charStart,
			charEnd: bucket.charStart + text.length,
			startMs: bucket.startMs,
			endMs: bucket.endMs,
			text,
		});
		bucket = null;
	};
	let cursor = 0;
	for (const cue of cues) {
		const line = cue.text;
		if (!bucket) {
			bucket = { startMs: cue.startMs, endMs: cue.endMs, lines: [line], charStart: cursor };
		} else {
			const tooLong = cue.endMs - bucket.startMs > maxMs;
			const tooMany = bucket.lines.join(' ').length + line.length > maxChars;
			if (tooLong || tooMany) {
				flush();
				bucket = { startMs: cue.startMs, endMs: cue.endMs, lines: [line], charStart: cursor };
			} else {
				bucket.lines.push(line);
				bucket.endMs = cue.endMs;
			}
		}
		cursor += line.length + 1;
	}
	flush();
	return chunks;
}

/** 毫秒 → 「12:03」/「1:02:03」（阅读用的短时间）。 */
export function shortTime(ms) {
	const total = Math.max(0, Math.round((Number(ms) || 0) / 1000));
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = total % 60;
	const pad = (n) => String(n).padStart(2, '0');
	return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/** cue → 纯文本（给「文字阅读」用，带时间前缀）。 */
export function cuesToText(cues) {
	return cues
		.map((cue) => `[${shortTime(cue.startMs)}] ${cue.text}`)
		.join('\n');
}

/** cue → WebVTT（给 <track> 用）。 */
export function cuesToVtt(cues) {
	const body = cues
		.map((cue, index) => `${index + 1}\n${formatTimestamp(cue.startMs, { vtt: true })} --> ${formatTimestamp(cue.endMs, { vtt: true })}\n${cue.text}`)
		.join('\n\n');
	return `WEBVTT\n\n${body}\n`;
}
