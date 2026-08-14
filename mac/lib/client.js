/**
 * DSH 提醒(macOS 版)— Client 半(手写 ModuleLoader bundle,格式与 uiopt/dsh 官方 client-* 包一致)
 *
 * 职责:检测本页面可见性(document.hidden || 窗口失焦),通过同源路由
 * POST /api/ds-turn-notify-mac/visibility 上报给 host。host 仅在"所有打开的
 * DSH 页面都不可见"时才提醒(notifyOnlyWhenHidden=true 时),用户正盯着页面时安静。
 * 页面被刷新/关闭时经 pagehide 上报 closed,删除 host 侧的可见性条目。
 * 浏览器代码零平台依赖,与 Windows 版一致;仅 ModuleLoader id 与路由
 * 改为 -mac 变体,避免与 Windows 版同时挂载时冲突。
 */
window.__ModuleLoader__.load({
	id: "ds-turn-notify-mac",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

		const ROUTE = "/api/ds-turn-notify-mac/visibility";
		const HEARTBEAT_MS = 30000;
		const NS = "DSH 提醒";

		// 生成持久随机 pageId(优先 crypto.randomUUID,否则随机字符串兜底)
		function genId() {
			try {
				if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
					return crypto.randomUUID();
				}
			} catch (e) { /* fallthrough */ }
			return "dsn-p-" + Math.random().toString(36).slice(2) + "-" + Date.now().toString(36);
		}

		function getPageId() {
			try {
				let id = sessionStorage.getItem("ds-turn-notify-mac.pageId");
				if (!id) {
					id = genId();
					sessionStorage.setItem("ds-turn-notify-mac.pageId", id);
				}
				return id;
			} catch (e) {
				return genId();
			}
		}

		// 本页面是否不可见(document.hidden 或窗口失焦)
		function isPageHidden() {
			try {
				if (typeof document !== "undefined" && document.hidden) return true;
				if (typeof document !== "undefined" && typeof document.hasFocus === "function") {
					return !document.hasFocus();
				}
				return false;
			} catch (e) {
				return false;
			}
		}

		function post(payload) {
			try {
				fetch(ROUTE, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(payload),
					keepalive: true,
				}).catch(function () { /* 静默失败 */ });
			} catch (e) { /* 静默失败 */ }
		}

		// 常规可见性上报
		function report() {
			post({ pageId: getPageId(), hidden: isPageHidden() });
		}

		// 页面关闭/刷新:通知 host 删除本页面条目
		function reportClosed() {
			post({ pageId: getPageId(), closed: true });
		}

		const entry = {
			name: "ds-turn-notify-client",
			apply(ctx) {
				// 全部监听器 + 心跳 interval 用 ctx.effect 注册,插件卸载时一并清理。
				ctx.effect(function () {
					const disposed = [];
					function add(target, type, fn) {
						try {
							target.addEventListener(type, fn);
							disposed.push(function () {
								try { target.removeEventListener(type, fn); } catch (e2) { /* 静默 */ }
							});
						} catch (e) { /* 静默 */ }
					}
					add(document, "visibilitychange", report);
					add(window, "focus", report);
					add(window, "blur", report);
					add(window, "pagehide", reportClosed);
					const timer = setInterval(report, HEARTBEAT_MS);
					report(); // 初始立即上报一次,host 尽快获知本页面当前可见性
					disposed.push(function () {
						try { clearInterval(timer); } catch (e) { /* 静默 */ }
					});
					return function () {
						for (let i = 0; i < disposed.length; i++) disposed[i]();
					};
				});
			},
		};

		exports.default = entry;
		exports.name = entry.name;
		exports.apply = entry.apply;
		return module.exports;
	}
});
