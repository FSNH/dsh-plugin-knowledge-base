// ============================================================================
// 模型工具：kb_list / kb_search / kb_read（全部只读）
//
// 只依赖 ctx.tools.register 约定，不 import 任何 @deepseek-ai 包：
//   { name, description, parameters, output: { schema, render }, execute, presentCall }
// parameters 只能使用 DSH 支持的 JSON Schema 子集。
// ============================================================================

const MAX_READ_CHARS = 6000;
const MAX_SEARCH_LIMIT = 20;

const HIT_SCHEMA = {
	type: 'object',
	additionalProperties: false,
	required: ['docId', 'name', 'locator', 'snippet', 'charStart'],
	properties: {
		docId: { type: 'string', description: '文档 id，可直接传给 kb_read' },
		name: { type: 'string', description: '文件名' },
		locator: { type: 'string', description: '给人看的定位：知识库 → 目录 → 文件' },
		heading: { type: 'string', description: '所在章节（可能为空）' },
		snippet: { type: 'string', description: '命中片段' },
		charStart: { type: 'number', description: '片段在正文里的起始字符偏移，传给 kb_read 的 offset' },
		page: { type: 'number', description: '页码（PDF/PPT），没有则为 0' },
	},
};

function formatBytes(bytes) {
	const value = Number(bytes) || 0;
	if (value < 1024) return `${value} B`;
	if (value < 1048576) return `${(value / 1024).toFixed(1)} KB`;
	return `${(value / 1048576).toFixed(1)} MB`;
}

export function createKnowledgeBaseTools({ store, index, pipeline, exam, uploader, pending }) {
	// ── kb_list ────────────────────────────────────────────────────────────
	const listTool = {
		name: 'kb_list',
		description:
			'列出用户的「个人知识库」：有哪些库、每个库里的目录结构。'
			+ '用户提到"知识库""我的资料""我之前存的那份文档"时，先调用它确认有什么，再用 kb_search 检索。',
		parameters: {
			type: 'object',
			additionalProperties: false,
			properties: {
				kbId: { type: 'string', description: '只列这个知识库；省略则列出全部库的概览' },
			},
		},
		output: {
			schema: {
				type: 'object',
				additionalProperties: false,
				required: ['summary', 'libraries'],
				properties: {
					summary: { type: 'string', description: '一句话概览' },
					libraries: {
						type: 'array',
						description: '知识库清单',
						items: {
							type: 'object',
							additionalProperties: false,
							required: ['id', 'name', 'docs'],
							properties: {
								id: { type: 'string', description: '知识库 id，可传给 kb_search 的 kbIds' },
								name: { type: 'string', description: '知识库名称' },
								docs: { type: 'number', description: '文档数' },
								tree: { type: 'string', description: '缩进的目录树文本（只在该库被指定时返回）' },
							},
						},
					},
				},
			},
			render: (_args, value) => [{ type: 'text', text: value.summary + (value.libraries.length ? `\n${value.libraries.map((item) => item.tree || `- ${item.name}（${item.docs} 篇）`).join('\n')}` : '') }],
		},
		async execute(args) {
			const only = typeof args.kbId === 'string' ? args.kbId.trim() : '';
			const libraries = store.listKbs().filter((kb) => !only || kb.id === only);
			if (!libraries.length) {
				return { summary: '还没有任何知识库（用户可以在左下角「知识库」页面新建）。', libraries: [] };
			}
			const out = libraries.map((kb) => {
				const base = { id: kb.id, name: kb.name, docs: kb.docs, tree: '' };
				if (!only) return base;
				const nodes = store.listNodes(kb.id);
				const byParent = new Map();
				for (const node of nodes) {
					const key = node.parentId ?? '';
					if (!byParent.has(key)) byParent.set(key, []);
					byParent.get(key).push(node);
				}
				const lines = [`- ${kb.name}（${kb.docs} 篇）`];
				const walk = (parentKey, depth) => {
					if (depth > 6) return;
					for (const node of byParent.get(parentKey) ?? []) {
						const mark = node.kind === 'folder' ? '📁' : '📄';
						const size = node.kind === 'doc' ? ` ${formatBytes(node.bytes)}` : '';
						const bad = node.status === 'failed' ? '（解析失败）' : '';
						lines.push(`${'  '.repeat(depth)}${mark} ${node.name}${size}${bad}`);
						if (node.kind === 'folder') walk(node.id, depth + 1);
					}
				};
				walk('', 1);
				return { ...base, tree: lines.join('\n') };
			});
			const total = out.reduce((sum, item) => sum + item.docs, 0);
			return { summary: `共 ${out.length} 个知识库、${total} 篇文档。`, libraries: out };
		},
	};

	// ── kb_search ──────────────────────────────────────────────────────────
	const searchTool = {
		name: 'kb_search',
		description:
			'在用户的个人知识库里做全文检索（中文、英文、编号都行），返回命中片段与定位。'
			+ '回答本地资料相关的问题前先用它；命中后可用 kb_read 读片段周围的正文。',
		parameters: {
			type: 'object',
			additionalProperties: false,
			required: ['query'],
			properties: {
				query: { type: 'string', description: '检索词，可以是关键词、短语或一句话' },
				kbIds: {
					type: 'array',
					description: '只在这些知识库里搜（可选）',
					items: { type: 'string' },
				},
				limit: { type: 'number', description: `最多返回几条（默认 8，上限 ${MAX_SEARCH_LIMIT}）` },
				mode: { type: 'string', enum: ['keyword', 'hybrid'], description: 'keyword=关键词；hybrid=关键词+向量（需要用户配置了向量服务）' },
			},
		},
		output: {
			schema: {
				type: 'object',
				additionalProperties: false,
				required: ['summary', 'hits'],
				properties: {
					summary: { type: 'string', description: '一句话结论：命中几条、用了什么模式' },
					hits: { type: 'array', description: '命中片段', items: HIT_SCHEMA },
				},
			},
			render: (_args, value) => {
				const lines = [value.summary];
				value.hits.forEach((hit, index) => {
					lines.push(`${index + 1}. ${hit.locator}${hit.heading ? ` · ${hit.heading}` : ''}${hit.page ? `（第 ${hit.page} 页）` : ''}`);
					lines.push(`   ${hit.snippet}`);
					lines.push(`   docId=${hit.docId} offset=${hit.charStart}`);
				});
				return [{ type: 'text', text: lines.join('\n') }];
			},
		},
		async execute(args) {
			const query = String(args.query ?? '').trim();
			const limit = Math.min(MAX_SEARCH_LIMIT, Math.max(1, Number(args.limit) || 8));
			const kbIds = Array.isArray(args.kbIds) ? args.kbIds.filter((item) => typeof item === 'string') : [];
			if (!query) return { summary: '检索词为空。', hits: [] };
			const result = await index.search({
				query,
				kbIds,
				limit,
				mode: args.mode === 'hybrid' ? 'hybrid' : 'keyword',
			});
			if (!result.hits.length) {
				return {
					summary: `在知识库里没有找到与「${query}」相关的内容（模式：${result.mode}）。可以先 kb_list 看看有哪些库和文档。`,
					hits: [],
				};
			}
			return {
				summary: `在知识库里命中 ${result.hits.length} 段与「${query}」相关的内容（模式：${result.mode}）。`,
				hits: result.hits.map((hit) => ({
					docId: hit.nodeId,
					name: hit.name,
					locator: hit.locator,
					heading: hit.heading || '',
					snippet: hit.snippet,
					charStart: hit.charStart,
					page: hit.page ?? 0,
				})),
			};
		},
	};

	// ── kb_read ────────────────────────────────────────────────────────────
	const readTool = {
		name: 'kb_read',
		description:
			'读取知识库里某篇文档的正文（按字符偏移分页，单次最多 6000 字）。'
			+ '先用 kb_search 拿到 docId 和 charStart，再用 offset 读命中位置附近的内容。',
		parameters: {
			type: 'object',
			additionalProperties: false,
			required: ['docId'],
			properties: {
				docId: { type: 'string', description: 'kb_search / kb_list 返回的文档 id' },
				offset: { type: 'number', description: '起始字符偏移，默认 0' },
				limit: { type: 'number', description: `本次最多读多少字（默认 ${MAX_READ_CHARS}，上限 ${MAX_READ_CHARS}）` },
			},
		},
		output: {
			schema: {
				type: 'object',
				additionalProperties: false,
				required: ['ok', 'summary', 'text'],
				properties: {
					ok: { type: 'boolean', description: '是否读取成功' },
					summary: { type: 'string', description: '一句话说明：哪个文件的哪一段' },
					text: { type: 'string', description: '正文片段' },
					next: { type: 'number', description: '下一页的 offset；为 0 表示已读完' },
					totalChars: { type: 'number', description: '全文总字数' },
				},
			},
			render: (_args, value) => [{ type: 'text', text: `${value.summary}\n\n${value.text}${value.next ? `\n\n（未完，next offset=${value.next}）` : ''}` }],
		},
		async execute(args) {
			const docId = String(args.docId ?? '').trim();
			const node = docId ? store.getNode(docId) : null;
			if (!node || node.kind !== 'doc') {
				return { ok: false, summary: `找不到文档 ${docId || '(空)'}；先用 kb_search 检索。`, text: '', next: 0, totalChars: 0 };
			}
			if (node.status === 'failed') {
				return { ok: false, summary: `《${node.name}》解析失败：${node.error || '未知原因'}`, text: '', next: 0, totalChars: 0 };
			}
			if (node.status !== 'ready') {
				return { ok: false, summary: `《${node.name}》还在解析中，稍后再试。`, text: '', next: 0, totalChars: 0 };
			}
			const full = store.getText(node.id);
			if (!full) {
				return { ok: false, summary: `《${node.name}》没有可读的正文。`, text: '', next: 0, totalChars: 0 };
			}
			const offset = Math.max(0, Math.min(full.length, Math.trunc(Number(args.offset) || 0)));
			const limit = Math.min(MAX_READ_CHARS, Math.max(200, Number(args.limit) || MAX_READ_CHARS));
			const end = Math.min(full.length, offset + limit);
			const text = full.slice(offset, end);
			const next = end < full.length ? end : 0;
			const crumb = store.breadcrumb(node.id);
			return {
				ok: true,
				summary: `《${node.name}》（${crumb}）第 ${offset}-${end} 字，共 ${full.length} 字。`,
				text,
				next,
				totalChars: full.length,
			};
		},
	};

	// ── kb_topic_save ──────────────────────────────────────────────────────
	// 让 agent 把"和用户谈定的学习目标 + 大纲"写回知识库（面板上的卡片就是它）。
	const topicSaveTool = {
		name: 'kb_topic_save',
		description:
			'把学习主题保存到知识库：学习目标 + 大纲（若干知识点）。'
			+ '只有在和用户确认过目标与知识点之后才调用；保存成功后告诉用户"已保存，回知识库的「对练」页就能看到"。',
		parameters: {
			type: 'object',
			additionalProperties: false,
			required: ['kbId', 'objective', 'outline'],
			properties: {
				kbId: { type: 'string', description: '知识库 id（kb_list 返回）' },
				docIds: { type: 'array', items: { type: 'string' }, description: '只考这些文档；省略或空数组 = 整库' },
				objective: { type: 'string', description: '学习目标，一句话，覆盖多个知识点（不是单个事实）' },
				totalTurns: { type: 'number', description: '总题数，默认 10；用户指定了就用他说的' },
				outline: {
					type: 'array',
					description: '大纲，按考察顺序排列，3~6 个知识点',
					items: {
						type: 'object',
						additionalProperties: false,
						required: ['title'],
						properties: {
							title: { type: 'string', description: '知识点标题' },
							turns: { type: 'number', description: '这个知识点考几题，1~4' },
							difficulty: { type: 'string', enum: ['recall', 'discern', 'apply'], description: '难度' },
						},
					},
				},
			},
		},
		output: {
			schema: {
				type: 'object',
				additionalProperties: false,
				required: ['ok', 'summary', 'topicId'],
				properties: {
					ok: { type: 'boolean' },
					summary: { type: 'string' },
					topicId: { type: 'string' },
				},
			},
			render: (_args, value) => [{ type: 'text', text: value.summary }],
		},
		async execute(args) {
			if (!exam?.saveTopic) return { ok: false, summary: '这个版本没有对练功能', topicId: '' };
			try {
				const outline = (Array.isArray(args.outline) ? args.outline : [])
					.map((item, index) => ({
						id: `kp${index + 1}`,
						title: String(item?.title ?? '').trim(),
						docIds: [],
					}))
					.filter((item) => item.title);
				const blueprint = (Array.isArray(args.outline) ? args.outline : []).map((item, index) => ({
					kpId: `kp${index + 1}`,
					turns: Math.min(Math.max(Number(item?.turns) || 2, 1), 4),
					difficulty: ['recall', 'discern', 'apply'].includes(item?.difficulty) ? item.difficulty : 'discern',
				}));
				const topic = exam.saveTopic({
					kbId: String(args.kbId ?? ''),
					docIds: Array.isArray(args.docIds) ? args.docIds.map(String) : [],
					objective: String(args.objective ?? ''),
					outline,
					totalTurns: Number(args.totalTurns) || 10,
					blueprint,
				});
				return {
					ok: true,
					summary: `已保存学习主题（${outline.length} 个知识点）：${topic.objective}`,
					topicId: topic.id,
				};
			} catch (error) {
				return { ok: false, summary: `保存失败：${error?.message ?? error}`, topicId: '' };
			}
		},
	};

	// ── kb_topic_list ──────────────────────────────────────────────────────
	const topicListTool = {
		name: 'kb_topic_list',
		description: '列出已经保存的学习主题（目标 + 知识点数），用来避免重复建同一个主题。',
		parameters: { type: 'object', additionalProperties: false, properties: {} },
		output: {
			schema: {
				type: 'object',
				additionalProperties: false,
				required: ['summary', 'topics'],
				properties: {
					summary: { type: 'string' },
					topics: {
						type: 'array',
						items: {
							type: 'object',
							additionalProperties: false,
							required: ['id', 'objective', 'kbName', 'kps'],
							properties: {
								id: { type: 'string' },
								objective: { type: 'string' },
								kbName: { type: 'string' },
								kps: { type: 'number' },
							},
						},
					},
				},
			},
			render: (_args, value) => [{ type: 'text', text: value.summary }],
		},
		async execute() {
			const topics = exam?.listTopics ? exam.listTopics(50) : [];
			return {
				summary: topics.length ? `已保存 ${topics.length} 个学习主题` : '还没有保存过学习主题',
				topics: topics.map((topic) => ({
					id: topic.id,
					objective: topic.objective,
					kbName: topic.kbName ?? '',
					kps: topic.outline.length,
				})),
			};
		},
	};

	// ── kb_exam_log ────────────────────────────────────────────────────────
	// 对练发生在会话里，agent 用这个工具把每一题写回库，面板才能回看。
	const examLogTool = {
		name: 'kb_exam_log',
		description:
			'记录一场对练：action=start 开始（返回 runId），action=turn 记录一道题（题目/回答/评分/点评），'
			+ 'action=finish 结束（写结论）。每问完一题就调用一次 turn，不要攒到最后。'
			+ 'turn 只给 topicId 也行——会自动开一场记录。',
		parameters: {
			type: 'object',
			additionalProperties: false,
			required: ['action'],
			properties: {
				action: { type: 'string', enum: ['start', 'turn', 'finish'], description: '要做的事' },
				topicId: { type: 'string', description: 'action=start 时必填：学习主题 id' },
				runId: { type: 'string', description: 'action=turn / finish 时用 start 返回的 id；turn 也可以只给 topicId，会自动开一场' },
				seq: { type: 'number', description: '第几题，省略则自动递增' },
				kpTitle: { type: 'string', description: '这道题考的知识点' },
				question: { type: 'string', description: '题目原文' },
				answer: { type: 'string', description: '我的回答原文' },
				score: { type: 'number', description: '这道题的得分 0~100' },
				verdict: { type: 'string', enum: ['full', 'partial', 'wrong', 'pass', 'near', 'fail'], description: 'turn 用 full/partial/wrong；finish 用 pass/near/fail' },
				comment: { type: 'string', description: '点评：对在哪、缺什么' },
				summary: { type: 'string', description: 'action=finish 时的总结' },
			},
		},
		output: {
			schema: {
				type: 'object',
				additionalProperties: false,
				required: ['ok', 'summary'],
				properties: {
					ok: { type: 'boolean' },
					summary: { type: 'string' },
					runId: { type: 'string' },
					seq: { type: 'number' },
				},
			},
			render: (_args, value) => [{ type: 'text', text: value.summary }],
		},
		async execute(args) {
			if (!exam?.logTurn) return { ok: false, summary: '这个版本没有对练记录', runId: '', seq: 0 };
			const action = String(args.action ?? '');
			try {
				if (action === 'start') {
					const { runId } = exam.startRun({ topicId: String(args.topicId ?? '') });
					return { ok: true, summary: `已开始记录（runId=${runId}）`, runId, seq: 0 };
				}
				if (action === 'turn') {
					const logged = exam.logTurn({
						runId: String(args.runId ?? ''),
						topicId: String(args.topicId ?? ''),
						seq: args.seq,
						kpTitle: args.kpTitle,
						question: args.question,
						answer: args.answer,
						score: args.score,
						verdict: ['full', 'partial', 'wrong'].includes(args.verdict) ? args.verdict : undefined,
						comment: args.comment,
					});
					return { ok: true, summary: `已记录第 ${logged.seq} 题（${logged.turnId}）`, runId: logged.runId, seq: logged.seq };
				}
				if (action === 'finish') {
					const run = exam.finishRun({
						runId: String(args.runId ?? ''),
						verdict: args.verdict,
						summary: args.summary,
					});
					return { ok: true, summary: `已结束记录：${run.turns} 题，结论 ${run.verdict || '未给'}`, runId: run.id, seq: run.turns };
				}
				return { ok: false, summary: `不认识的 action：${action}`, runId: '', seq: 0 };
			} catch (error) {
				return { ok: false, summary: `记录失败：${error?.message ?? error}`, runId: '', seq: 0 };
			}
		},
	};


	// ── kb_quiz_save ───────────────────────────────────────────────────────
	// 刷题模式下，AI 每判完一题就把题目存进知识库题库。
	const quizSaveTool = {
		name: 'kb_quiz_save',
		description:
			'把一道刷题（单选/多选）存进知识库题库：题干、选项、正确答案、解析。'
			+ '每判完一题就调用一次；保存成功后告诉用户题目已入库。',
		parameters: {
			type: 'object',
			additionalProperties: false,
			required: ['topicId', 'stem', 'options', 'answer'],
			properties: {
				topicId: { type: 'string', description: '学习主题 id' },
				kpTitle: { type: 'string', description: '这道题对应的知识点' },
				stem: { type: 'string', description: '题干（不含题号和"（单选）"这类标注）' },
				options: {
					type: 'array',
					description: '选项，2~6 个。两种写法都行：[{key:"A",text:"…"}, …] 或 ["A. …", "B. …"]',
				},
				answer: {
					description: '正确答案：["A"] / ["A","C"] / "A" / "AC" 都行',
				},
				explanation: { type: 'string', description: '解析：为什么选它、其它选项错在哪' },
			},
		},
		output: {
			schema: {
				type: 'object',
				additionalProperties: false,
				required: ['ok', 'summary', 'itemId'],
				properties: {
					ok: { type: 'boolean' },
					summary: { type: 'string' },
					itemId: { type: 'string' },
					duplicate: { type: 'boolean' },
				},
			},
			render: (_args, value) => [{ type: 'text', text: value.summary }],
		},
		async execute(args) {
			if (!exam?.saveQuizItem) return { ok: false, summary: '这个版本没有题库', itemId: '' };
			try {
				const result = exam.saveQuizItem({
					topicId: String(args.topicId ?? ''),
					kpTitle: args.kpTitle,
					stem: args.stem,
					options: Array.isArray(args.options) ? args.options : [],
					answer: Array.isArray(args.answer) ? args.answer : [args.answer],
					explanation: args.explanation,
				});
				return {
					ok: true,
					summary: result.duplicate ? '这道题题库里已经有过了，跳过' : `已存入题库（${result.id}）`,
					itemId: result.id,
					duplicate: result.duplicate,
				};
			} catch (error) {
				const hint = error?.code === 'no_topic'
					? '（topicId 用会话开头给出的那个；不确定就先调 kb_topic_list 查）'
					: '';
				return { ok: false, summary: `入库失败：${error?.message ?? error}${hint}`, itemId: '' };
			}
		},
	};

	// ── kb_upload ──────────────────────────────────────────────────────────
	const uploadTool = {
		name: 'kb_upload',
		description:
			'把文件或对话里生成的文本存进「个人知识库」（入库后自动解析、建索引，可用 kb_search 检索）。'
			+ '两种来源二选一：paths（本地文件绝对路径，可多个）或 content + name（直接写成文本文件）。'
			+ '\n\n两条规矩：'
			+ '① 不确定放哪个库时不要猜——先不带 kbId / kbName 调一次，会返回候选库清单或「还没有知识库」，问用户选哪个（或是否新建）；'
			+ '新建知识库必须用户同意，用 createKb:true 且 kbName 不能与已有库重名。'
			+ '② 目标位置已有同名文件时会返回 needsDecision:"nameConflict"，不要自己决定——问用户「覆盖 / 改名保留两份 / 跳过」，'
			+ '再带 onConflict 重调一次。',
		parameters: {
			type: 'object',
			additionalProperties: false,
			properties: {
				paths: {
					type: 'array',
					items: { type: 'string' },
					maxItems: 20,
					description: '本地文件绝对路径，可多个（和 content 二选一）',
				},
				content: { type: 'string', description: '要直接存成文件的文本内容（配合 name）' },
				name: { type: 'string', description: '文件名，含扩展名，如 「周会纪要.md」「报价单.csv」' },
				kbId: { type: 'string', description: '目标知识库 id（来自 kb_list）' },
				kbName: { type: 'string', description: '目标知识库名称；不存在时只有 createKb:true 才会新建' },
				folder: { type: 'string', description: '库内路径，如 「2026/周报」，不存在会自动逐级创建；省略=根目录' },
				createKb: { type: 'boolean', description: '允许新建知识库（默认 false，必须先得到用户确认）' },
				onConflict: {
					type: 'string',
					enum: ['ask', 'rename', 'replace', 'skip'],
					description: '同名文件怎么处理：ask（默认，返回让用户选）/ rename（改名保留两份）/ replace（覆盖）/ skip（跳过）',
				},
				wait: { type: 'boolean', description: '是否等解析完成再返回（最多 30 秒，默认 false）' },
			},
			anyOf: [
				{ required: ['paths'] },
				{ required: ['content', 'name'] },
			],
		},
		output: {
			schema: {
				type: 'object',
				additionalProperties: true,
				required: ['ok', 'summary'],
				properties: {
					ok: { type: 'boolean', description: 'true=已入库；false=等用户做决定（不是报错）' },
					summary: { type: 'string', description: '一句话结果，可直接展示给用户' },
					needsDecision: {
						type: 'string',
						enum: ['pickLibrary', 'createLibrary', 'libraryExists', 'nameConflict'],
						description: '需要用户决定的事项',
					},
					kb: {
						type: 'object',
						additionalProperties: false,
						properties: {
							id: { type: 'string' },
							name: { type: 'string' },
						},
					},
					created: { type: 'boolean', description: '是否顺带新建了知识库' },
					folder: { type: 'string' },
					libraries: {
						type: 'array',
						items: {
							type: 'object',
							additionalProperties: false,
							properties: {
								id: { type: 'string' },
								name: { type: 'string' },
								docs: { type: 'number' },
							},
						},
					},
					conflicts: {
						type: 'array',
						items: {
							type: 'object',
							additionalProperties: false,
							properties: {
								name: { type: 'string' },
								nodeId: { type: 'string' },
								path: { type: 'string' },
							},
						},
					},
					uploaded: {
						type: 'array',
						items: {
							type: 'object',
							additionalProperties: false,
							properties: {
								nodeId: { type: 'string' },
								name: { type: 'string' },
								path: { type: 'string' },
								bytes: { type: 'number' },
								ext: { type: 'string' },
								chars: { type: 'number' },
								status: { type: 'string' },
							},
						},
					},
					deduped: { type: 'array', items: { type: 'object', additionalProperties: true } },
					skipped: { type: 'array', items: { type: 'object', additionalProperties: true } },
				},
			},
			render: (_args, value) => {
				if (!value.ok) return [{ type: 'text', text: value.summary }];
				const lines = [value.summary];
				for (const item of value.uploaded ?? []) {
					lines.push(`  ✓ ${item.name}${item.path ? ` → ${item.path}` : ''}（${item.status === 'ready' ? '已就绪' : '解析中'}）`);
				}
				for (const item of value.deduped ?? []) lines.push(`  = ${item.name}（已存在，复用）`);
				for (const item of value.skipped ?? []) lines.push(`  ✗ ${item.name}：${item.reason}`);
				return [{ type: 'text', text: lines.join('\n') }];
			},
		},
		async execute(args) {
			if (!uploader) return { ok: false, summary: '上传组件没初始化，暂时不能用。' };
			const input = args ?? {};
			try {
				const first = await uploader.upload(input);
				if (first.ok || !first.needsDecision) return first;
				if (!pending) return first;

				// 需要用户选库 / 新建 / 处理重名：登记任务，面板弹窗；这里最多等 120 秒
				const { id } = pending.create({
					needsDecision: first.needsDecision,
					summary: first.summary,
					args: input,
					conflicts: first.conflicts ?? [],
					libraries: first.libraries ?? [],
					missing: first.missing ?? '',
				});
				const waited = await pending.wait(id, 120_000);
				if (waited && waited.timeout) {
					return {
						ok: false,
						pending: true,
						pendingId: id,
						needsDecision: first.needsDecision,
						summary: `${first.summary}\n（确认窗 30 分钟内有效：打开左侧栏「知识库」面板就会弹出，选好点「确认入库」）${
							(() => {
								const stats = pending.stats?.() ?? null;
								if (!stats) return '';
								if (!stats.pollCount) return '\n【诊断】面板一次都没来取任务——知识库面板可能没打开，或客户端是旧版本（需要刷新页面）。';
								const ago = Math.max(0, Math.round((Date.now() - stats.lastPollAt) / 1000));
								return `\n【诊断】面板已轮询 ${stats.pollCount} 次，最近一次 ${ago} 秒前。`;
							})()
						}`,
					};
				}
				if (waited && waited.cancelled) {
					return { ok: false, cancelled: true, summary: '已取消，没有写入任何文件。' };
				}
				if (waited && waited.expired) {
					return { ok: false, summary: '这次确认已经过期了，要重新发起一次上传吗？' };
				}
				return waited ?? first;
			} catch (error) {
				return { ok: false, summary: `上传失败：${error instanceof Error ? error.message : String(error)}` };
			}
		},
	};

	return [listTool, searchTool, readTool, topicSaveTool, topicListTool, examLogTool, quizSaveTool, uploadTool];
}
