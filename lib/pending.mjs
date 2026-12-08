// ============================================================================
// 「等我确认」任务：会话里调 kb_upload 需要用户做决定时（选库 / 新建 / 重名），
// 在面板弹出对话框；用户点完，面板调 /pending/confirm，这里把结果交回给工具。
//
// 生命周期：create → （wait 120 秒）→ confirm/cancel/过期。
// 存在内存里即可：任务本身就是一次交互，进程重启后重来比持久化更简单。
// ============================================================================
import { newId, nowMs } from './util.mjs';

const DEFAULT_TTL_MS = 30 * 60_000;
const MAX_PENDING = 20;

export function createPendingDecisions({ logger, ttlMs = DEFAULT_TTL_MS } = {}) {
	const items = new Map();
	// 面板每 2.5 秒会拉一次 /pending；记下来，工具超时时就能判断「面板到底在不在轮询」
	let pollCount = 0;
	let lastPollAt = 0;

	function sweep() {
		const now = nowMs();
		for (const [id, item] of items) {
			if (item.settled || now - item.createdAt > ttlMs) items.delete(id);
		}
	}

	/**
	 * 登记一个待确认任务。
	 * @param {object} payload { needsDecision, summary, args, conflicts?, libraries? }
	 * @returns {{id:string, item:object}}
	 */
	function create(payload) {
		sweep();
		while (items.size >= MAX_PENDING) {
			const oldest = [...items.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt)[0];
			if (!oldest) break;
			items.delete(oldest[0]);
		}
		const id = newId('p');
		const item = {
			id,
			needsDecision: payload.needsDecision,
			summary: payload.summary ?? '',
			args: payload.args ?? {},
			conflicts: payload.conflicts ?? [],
			libraries: payload.libraries ?? [],
			missing: payload.missing ?? '',
			createdAt: nowMs(),
			settled: false,
			waiters: [],
		};
		items.set(id, item);
		logger?.info?.(`[knowledge-base] 待确认任务 ${id}（${item.needsDecision}）：${item.summary}`);
		return { id, item };
	}

	/** 给面板看的精简版（不带 args 里的文件内容）。 */
	function publicItem(item) {
		const { content, paths, ...rest } = item.args ?? {};
		return {
			id: item.id,
			needsDecision: item.needsDecision,
			summary: item.summary,
			conflicts: item.conflicts,
			libraries: item.libraries,
			missing: item.missing,
			createdAt: item.createdAt,
			files: Array.isArray(paths) ? paths.map((p) => ({ source: p, name: String(p).split(/[\\/]/).pop() })) : [],
			hasContent: typeof content === 'string' && content.length > 0,
			contentName: typeof item.args?.name === 'string' ? item.args.name : '',
			folder: typeof item.args?.folder === 'string' ? item.args.folder : '',
		};
	}

	function list() {
		pollCount += 1;
		lastPollAt = nowMs();
		sweep();
		return [...items.values()].filter((item) => !item.settled).map(publicItem);
	}

	function get(id) {
		return items.get(id) ?? null;
	}

	/** 结算：把结果交给正在等待的工具。 */
	function settle(id, result) {
		const item = items.get(id);
		if (!item) return false;
		item.settled = true;
		const waiters = item.waiters.splice(0, item.waiters.length);
		for (const resolve of waiters) {
			try { resolve(result); } catch { /* ignore */ }
		}
		items.delete(id);
		return true;
	}

	/** 工具侧：等用户点，最多 timeoutMs（默认 120 秒）。 */
	function wait(id, timeoutMs = 120_000) {
		const item = items.get(id);
		if (!item) return Promise.resolve({ expired: true });
		return new Promise((resolve) => {
			let done = false;
			const finish = (value) => {
				if (done) return;
				done = true;
				resolve(value);
			};
			item.waiters.push(finish);
			setTimeout(() => finish({ timeout: true }), timeoutMs).unref?.();
		});
	}

	function stats() {
		return { pollCount, lastPollAt, open: [...items.values()].filter((item) => !item.settled).length };
	}

	return { create, list, get, settle, wait, sweep, publicItem, stats };
}
