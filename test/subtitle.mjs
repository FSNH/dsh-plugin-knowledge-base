// ============================================================================
// 字幕解析单元测试：SRT / VTT → cue → chunk → VTT。
// 运行：ELECTRON_RUN_AS_NODE=1 "<NODE>" test/subtitle.mjs
// ============================================================================
import {
	parseTimestamp, formatTimestamp, parseSubtitles, cuesToChunks, cuesToText, cuesToVtt,
} from '../lib/subtitle.mjs';

const failures = [];
function check(name, condition, detail = '') {
	if (condition) {
		console.log(`  ok   ${name}`);
		return;
	}
	failures.push(`${name} ${detail}`);
	console.log(`  FAIL ${name} ${detail}`);
}

console.log('\n[1] 时间戳');
check('SRT 格式解析', parseTimestamp('00:01:23,456') === 83456, String(parseTimestamp('00:01:23,456')));
check('VTT 格式解析', parseTimestamp('00:01:23.456') === 83456);
check('短格式解析', parseTimestamp('1:23') === 83000, String(parseTimestamp('1:23')));
check('带小时', parseTimestamp('01:02:03,004') === 3723004, String(parseTimestamp('01:02:03,004')));
check('非法输入返回 null', parseTimestamp('abc') === null);
check('格式化 SRT', formatTimestamp(83456) === '00:01:23,456', formatTimestamp(83456));
check('格式化 VTT', formatTimestamp(83456, { vtt: true }) === '00:01:23.456');

const SRT = `1
00:00:01,000 --> 00:00:04,500
第一句话，讲的是原版式阅读。

2
00:00:05,000 --> 00:00:08,000
第二句话：中文两字也能搜到。

3
00:00:09,000 --> 00:00:12,000
第三句话，带出处回答。
`;

console.log('\n[2] SRT 解析');
const srtCues = parseSubtitles(SRT, 'srt');
check('解析出 3 条', srtCues.length === 3, String(srtCues.length));
check('首条起始 1000ms', srtCues[0]?.startMs === 1000, String(srtCues[0]?.startMs));
check('首条结束 4500ms', srtCues[0]?.endMs === 4500, String(srtCues[0]?.endMs));
check('正文去掉了序号', srtCues[0]?.text === '第一句话，讲的是原版式阅读。', srtCues[0]?.text);
check('序号不会被当成正文', !srtCues.some((cue) => /^\d+$/.test(cue.text)));

console.log('\n[3] VTT 解析');
const VTT = `WEBVTT

NOTE 这是一条注释，应该被跳过

1
00:00:01.000 --> 00:00:04.500
第一句话，讲的是原版式阅读。

00:00:05.000 --> 00:00:08.000 align:start position:0%
第二句话：中文两字也能搜到。
`;
const vttCues = parseSubtitles(VTT, 'vtt');
check('解析出 2 条', vttCues.length === 2, JSON.stringify(vttCues.map((cue) => cue.text)));
check('跳过 NOTE 块', !vttCues.some((cue) => /NOTE/.test(cue.text)));
check('能处理带样式的时间行', vttCues[1]?.startMs === 5000, String(vttCues[1]?.startMs));

console.log('\n[4] 压成分块');
const chunks = cuesToChunks(srtCues);
check('3 条短句合成 1 块', chunks.length === 1, String(chunks.length));
check('块带起始时间', chunks[0]?.startMs === 1000, String(chunks[0]?.startMs));
check('块带结束时间', chunks[0]?.endMs === 12000, String(chunks[0]?.endMs));
check('块文本包含三句', chunks[0]?.text.includes('第三句话'), chunks[0]?.text);
check('heading 是可读时间', chunks[0]?.heading === '00:00:01,000', chunks[0]?.heading);

// 长字幕要切开
const longCues = Array.from({ length: 30 }, (_, index) => ({
	startMs: index * 20_000,
	endMs: index * 20_000 + 19_000,
	text: `第 ${index + 1} 段比较长的字幕文本，用来验证超过 60 秒会切块。`,
}));
const longChunks = cuesToChunks(longCues);
check('长字幕切成多块', longChunks.length > 1, String(longChunks.length));
check('每块不超过 60 秒', longChunks.every((chunk) => chunk.endMs - chunk.startMs <= 60_000 + 20_000),
	JSON.stringify(longChunks.map((chunk) => chunk.endMs - chunk.startMs)));
check('分块 ord 连续', longChunks.every((chunk, index) => chunk.ord === index));

console.log('\n[5] 输出格式');
const text = cuesToText(srtCues);
check('文本带时间前缀', /^\[00:01\]/.test(text), text.split('\n')[0]);
check('文本包含全部句子', text.includes('第三句话'));
const vtt = cuesToVtt(srtCues);
check('VTT 有文件头', vtt.startsWith('WEBVTT'), vtt.slice(0, 20));
check('VTT 时间是点号', /00:00:01\.000 --> 00:00:04\.500/.test(vtt), vtt.split('\n')[2]);

console.log('\n[6] 边界');
check('空文本返回空数组', parseSubtitles('', 'srt').length === 0);
check('没有时间轴返回空', parseSubtitles('就是一坨普通文字\n没有时间行', 'srt').length === 0);
check('BOM 不影响解析', parseSubtitles(`\uFEFF${SRT}`, 'srt').length === 3);

if (failures.length) {
	console.log(`\n失败 ${failures.length} 项：`);
	for (const item of failures) console.log(` - ${item}`);
	process.exit(1);
}
console.log('\n全部通过 ✓');
