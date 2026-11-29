/**
 * TV / D-Pad 焦点导航引擎
 *
 * 电视遥控器方向键在 Android WebView 里被映射成 Arrow* 键盘事件。
 * 本模块在捕获阶段接管方向键，用「几何最近邻 + 主轴投影」算法在可聚焦
 * 元素之间移动焦点，从而让原生 WebView 控件树支持遥控器操作。
 *
 * 设计约束：
 *  - 不引入任何第三方依赖（保持前端 21 个依赖的现状）。
 *  - 播放态（app.watching）且焦点不在控制条内时，完全放行给 Feed.tsx
 *    原有的方向键语义（上下切集、左右快退快进）。
 *  - 输入框 / range 滑块 / contenteditable 一律放行，避免破坏文本编辑与拖动。
 *  - 有 open 的 <dialog> 时，候选集限制在 dialog 内部，避免焦点跑到背景。
 */

import { useEffect } from "react";

export type DpadDirection = "up" | "down" | "left" | "right";

const KEY_MAP: Record<string, DpadDirection> = {
  ArrowUp: "up",
  ArrowDown: "down",
  ArrowLeft: "left",
  ArrowRight: "right",
  // 少数机顶盒 WebView 会把 D-Pad 上报成数字键盘方向键
  "37": "left",
  "38": "up",
  "39": "right",
  "40": "down",
};

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  'input:not([disabled]):not([type="hidden"])',
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
  '[role="button"]:not([aria-disabled="true"])',
].join(",");

const NATIVE_INPUT_SELECTOR =
  'input[type="range"], input[type="number"], input[type="text"], input[type="search"], input[type="password"], input[type="email"], textarea, select, [contenteditable="true"]';

const CONTROL_ZONE_SELECTOR =
  ".desktop-controls, .hg-player-ui, .hg-mobile-control-row, .player-root, [role=dialog], dialog[open]";

type Box = {
  el: HTMLElement;
  cx: number;
  cy: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
};

function isVisible(el: HTMLElement): boolean {
  const rect = el.getBoundingClientRect();
  if (rect.width < 2 || rect.height < 2) return false;
  const style = getComputedStyle(el);
  if (style.visibility === "hidden" || style.display === "none" || style.opacity === "0") return false;
  // inert / hidden / aria-hidden 的祖先一律不算候选
  let node: HTMLElement | null = el;
  while (node) {
    if (node.hidden || node.hasAttribute("inert")) return false;
    if (node.getAttribute("aria-hidden") === "true") return false;
    node = node.parentElement;
  }
  return true;
}

function boxOf(el: HTMLElement): Box {
  const r = el.getBoundingClientRect();
  return {
    el,
    cx: r.left + r.width / 2,
    cy: r.top + r.height / 2,
    left: r.left,
    right: r.right,
    top: r.top,
    bottom: r.bottom,
  };
}

function collect(root: ParentNode): HTMLElement[] {
  const nodes = Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  // 根节点本身若可聚焦也算（例如 dialog 容器带 tabindex）
  if (root instanceof HTMLElement && root.matches(FOCUSABLE_SELECTOR)) nodes.unshift(root);
  return nodes.filter(isVisible);
}

/** 方向与可视程度打分：越小越好，null 表示不在该方向上。 */
function directionalScore(from: Box, to: Box, dir: DpadDirection): number | null {
  const dx = to.cx - from.cx;
  const dy = to.cy - from.cy;
  const TOLERANCE = 2; // 像素级重叠视为同位置，忽略
  let primary: number;
  let secondary: number;
  switch (dir) {
    case "right":
      primary = dx;
      secondary = Math.abs(dy);
      if (primary <= TOLERANCE) return null;
      break;
    case "left":
      primary = -dx;
      secondary = Math.abs(dy);
      if (primary <= TOLERANCE) return null;
      break;
    case "down":
      primary = dy;
      secondary = Math.abs(dx);
      if (primary <= TOLERANCE) return null;
      break;
    case "up":
      primary = -dy;
      secondary = Math.abs(dx);
      if (primary <= TOLERANCE) return null;
      break;
  }
  // 主轴距离为主，副轴偏移重罚（2.4），保证横向移动优先留在同一行
  return primary + secondary * 2.4;
}

function focusFirst(root: ParentNode): boolean {
  const list = collect(root);
  if (!list.length) return false;
  // 优先 autofocus，否则取 DOM 顺序第一个
  const target = list.find((el) => el.hasAttribute("autofocus")) || list[0];
  target.focus({ preventScroll: true });
  target.scrollIntoView({ block: "nearest", inline: "nearest" });
  mark(target);
  return true;
}

let lastFocused: HTMLElement | null = null;

function mark(el: HTMLElement) {
  if (lastFocused && lastFocused !== el) lastFocused.removeAttribute("data-tvfocus");
  el.setAttribute("data-tvfocus", "1");
  lastFocused = el;
}

function moveFocus(dir: DpadDirection, root: ParentNode): boolean {
  const candidates = collect(root);
  if (!candidates.length) return false;

  const active = document.activeElement as HTMLElement | null;
  if (!active || active === document.body || !candidates.includes(active)) {
    return focusFirst(root);
  }

  const from = boxOf(active);
  let best: HTMLElement | null = null;
  let bestScore = Number.POSITIVE_INFINITY;
  for (const el of candidates) {
    if (el === active) continue;
    const score = directionalScore(from, boxOf(el), dir);
    if (score !== null && score < bestScore) {
      bestScore = score;
      best = el;
    }
  }
  if (!best) return false;
  best.focus({ preventScroll: true });
  best.scrollIntoView({ block: "nearest", inline: "nearest" });
  mark(best);
  return true;
}

export type DpadOptions = {
  enabled: boolean;
  /** 播放器是否处于激活态；激活且焦点不在控制条内时放行方向键给播放器 */
  playerActive?: boolean;
  /** 页面切换时变更，用于自动把焦点落到新页面首个控件 */
  resetKey?: string | number;
};

/**
 * 在组件树顶层调用一次即可。返回 void，内部自行管理监听器生命周期。
 */
export function useDpadNavigation({ enabled, playerActive = false, resetKey }: DpadOptions) {
  useEffect(() => {
    const root = document.documentElement;
    if (!enabled) {
      root.classList.remove("tv-mode");
      root.removeAttribute("data-tv-mode");
      return;
    }
    root.classList.add("tv-mode");
    root.setAttribute("data-tv-mode", "1");

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const dir = KEY_MAP[event.key] || KEY_MAP[String(event.keyCode)];
      if (!dir) return;

      const target = event.target as HTMLElement | null;
      // 文本输入 / 滑块：交给原生，别抢
      if (target?.matches(NATIVE_INPUT_SELECTOR) || target?.isContentEditable) return;

      // 播放态且焦点不在控制条/对话框内：放行给 Feed.tsx 的快进/切集逻辑
      if (playerActive && !target?.closest(CONTROL_ZONE_SELECTOR)) return;

      // 有打开的对话框时只在对话框内导航
      const dialog = document.querySelector<HTMLDialogElement>("dialog[open]");
      const scope: ParentNode = dialog || document;
      if (moveFocus(dir, scope)) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };

    // 捕获阶段注册，保证先于 Feed.tsx 的 window bubble 监听器
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      root.classList.remove("tv-mode");
      root.removeAttribute("data-tv-mode");
    };
  }, [enabled, playerActive]);

  // 页面/标签切换后把焦点落到新页面的第一个控件
  useEffect(() => {
    if (!enabled) return;
    const timer = window.setTimeout(() => {
      const active = document.activeElement as HTMLElement | null;
      if (!active || active === document.body) focusFirst(document);
      else mark(active);
    }, 120);
    return () => window.clearTimeout(timer);
  }, [enabled, resetKey]);
}
