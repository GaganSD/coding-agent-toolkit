import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Pi 1.6's private fullscreen renderer and layout frame, as seen by widget factories.
interface ComponentNode {
  children?: ComponentNode[];
  entries?: { component: ComponentNode }[];
  child?: ComponentNode; // Slate's padded tool result
  render?(width: number): readonly string[];
}
interface PrimaryScrollView {
  primary: boolean;
  isFollowingEnd: boolean;
  scrollTop: number;
  contentHeight: number;
  viewportHeight: number;
  scrollBy(lines: number): number;
}
interface LayoutBox {
  component: ComponentNode;
  children: LayoutBox[];
  rect: { width: number; height: number };
  scrollView?: PrimaryScrollView;
}
interface FullscreenTui {
  doRender(): void;
  invalidate(): void;
  requestRender(force?: boolean): void;
  requestImmediateRender(): void;
  routeWheel(event: unknown, delta: number): void;
  contentChanged: boolean;
  altScreenActive: boolean;
  stopped: boolean;
  layoutRoot?: ComponentNode;
  currentLayout?: { root: LayoutBox; lines: string[]; primaryScrollView?: PrimaryScrollView };
}

type Sample = ["frame", number, boolean, number] | ["request", number, string?];
const SPLIT = Symbol.for("pi-slate.sidebar-split");
const HEADING = "Synthetic scroll benchmark ready";

function* components(root: ComponentNode | undefined, skip?: ComponentNode): Generator<ComponentNode> {
  if (!root) return;
  yield root;
  if (root === skip) return;
  for (const child of root.entries?.map((entry) => entry.component) ?? root.children ?? []) {
    yield* components(child, skip);
  }
}

function primaryBox(box: LayoutBox | undefined, view: PrimaryScrollView): LayoutBox | undefined {
  if (box?.scrollView === view) return box;
  for (const child of box?.children ?? []) {
    const match = primaryBox(child, view);
    if (match) return match;
  }
}

function maxScrollTop(view: PrimaryScrollView | undefined): number | null {
  return view?.primary && Number.isFinite(view.contentHeight) && Number.isFinite(view.viewportHeight)
    ? Math.max(0, view.contentHeight - view.viewportHeight) : null;
}

// Check each routed call while its bounds are stable. Streaming may move the
// viewport again before the driver snapshots the end of the burst.
export function checkedWheelScroll(view: PrimaryScrollView, scrollBy: PrimaryScrollView["scrollBy"],
  lines: number, onMismatch: (message: string) => void): number {
  const bottom = Math.max(0, view.contentHeight - view.viewportHeight);
  const start = view.isFollowingEnd ? bottom : view.scrollTop;
  const expected = Math.max(0, Math.min(bottom, start + lines));
  const overflow = scrollBy.call(view, lines);
  if (view.scrollTop !== expected) {
    onMismatch(`Wheel scroll of ${lines} lines from ${start} expected scrollTop ${expected}, got ${view.scrollTop}`);
  }
  return overflow;
}

function transcript(tui: FullscreenTui) {
  const frame = tui.currentLayout;
  const view = frame?.primaryScrollView;
  const box = view && primaryBox(frame?.root, view)?.children[0];
  const document = box?.component;
  // Mirrors Slate's findChatContainer. ChatSurface owns both methods on this instance.
  const chat = document && (document.children?.filter((child) => child.constructor.name === "Container").at(-1) ?? document);
  return { document, chat, width: box?.rect.width };
}

/** Sample one warm render at its actual layout width, before any timed burst. */
function sampleProjection(tui: FullscreenTui) {
  const { chat, width } = transcript(tui);
  if (!chat?.children || !chat.render || !width) throw new Error("Cannot inspect the rendered chat projection");
  const children = chat.children;
  const painted = new Set<ComponentNode>();
  const restore: Array<() => void> = [];
  try {
    for (const child of children) {
      const { render } = child;
      if (!render) throw new Error("Cannot observe a chat child's render");
      const ownRender = Object.getOwnPropertyDescriptor(child, "render");
      child.render = function (columns) { painted.add(child); return render.call(this, columns); };
      restore.push(() => {
        if (ownRender) Object.defineProperty(child, "render", ownRender);
        else delete child.render;
      });
    }
    chat.render(width);
  } finally {
    for (const undo of restore) undo();
  }
  return { children: children.length, rendered: painted.size };
}

function inspect(tui: FullscreenTui, diffViews: number) {
  const frame = tui.currentLayout;
  const view = frame?.primaryScrollView;
  const split = Boolean(tui.layoutRoot && Reflect.get(tui.layoutRoot, SPLIT));
  const sidebar = split && frame?.root.component === tui.layoutRoot && Boolean(frame?.root.children.slice(1)
    .some((box) => box.rect.width > 0 && box.rect.height > 0));
  const { document, chat } = transcript(tui);
  const chatAdapter = chat !== undefined && Object.hasOwn(chat, "render") && Object.hasOwn(chat, "handleMouse");
  const names = new Set([...components(tui.layoutRoot, chat), ...components(document, chat)].map((node) => node.constructor.name));
  return {
    scrollTop: view?.primary && Number.isFinite(view.scrollTop) ? view.scrollTop : null,
    maxScrollTop: maxScrollTop(view),
    starlineEditor: names.has("PolishedEditor"),
    chat_adapter: chatAdapter,
    surfaces: { header: names.has("SlateHeader"), footer: names.has("SlateFooter"), editor: names.has("ComposerEditor"),
      sidebar, "tool-cards": diffViews > 0 },
  };
}

export default async function (pi: ExtensionAPI) {
  const out = process.env.PI_SCROLL_PROBE;
  const status = process.env.PI_SCROLL_STATUS;
  if (!out || !status) throw new Error("PI_SCROLL_PROBE and PI_SCROLL_STATUS are required");
  const stacks = process.env.PI_SCROLL_STACKS === "1";
  const quietMs = Number(process.env.PI_SCROLL_QUIET_MS);
  const stagePath = process.env.PI_SCROLL_BUSY_STAGE;
  const busy = stagePath ? (await import("./busy.ts")).installBusyProvider(pi) : undefined;
  type Status = ReturnType<typeof inspect> & {
    ready: boolean; diffViews: number; pendingDiffs: number; hostHighlightSettled: boolean;
    wheelLines: { wheel_up: number; wheel_down: number }; scrollRangeRevision: number;
    busy?: NonNullable<typeof busy>["state"];
    chat_projection?: ReturnType<typeof sampleProjection>;
  };
  let sequence = 0;
  function publish(sample: Status | { error: string }) {
    writeFileSync(`${status}.tmp`, JSON.stringify({ seq: ++sequence, ...sample }));
    renameSync(`${status}.tmp`, status!);
  }

  let lastStartupActivity = Date.now();
  let ready = false, sawHeading = false, hostHighlightSettled = false;
  let diffViews = 0, pendingDiffs = 0;
  const seenDiffs = new WeakSet<ComponentNode>();
  const unobservedDiffs = new Set<ComponentNode>();
  function observeHighlightJobs() {
    for (const diff of unobservedDiffs) {
      // Read existing jobs only. Older Slate revisions used a `ready` data property
      // or a lazy getter; never invoke that getter and start offscreen work.
      const job = Object.getOwnPropertyDescriptor(diff, "highlighting")?.value
        ?? Object.getOwnPropertyDescriptor(diff, "ready")?.value;
      if (!(job instanceof Promise)) continue;
      unobservedDiffs.delete(diff);
      pendingDiffs++;
      lastStartupActivity = Date.now();
      const settled = () => { pendingDiffs--; lastStartupActivity = Date.now(); };
      void job.then(settled, settled);
    }
  }
  // Count constructed views without requiring all of them to be painted.
  pi.registerToolRenderer((name, next) => {
    const original = next();
    if ((name !== "edit" && name !== "write") || !original?.renderResult) return original;
    return { ...original, renderResult(...args) {
      const component = original.renderResult!(...args);
      const node = component as ComponentNode | undefined;
      const diff = node?.constructor.name === "DiffView" ? node : node?.child;
      if (diff?.constructor.name === "DiffView" && !seenDiffs.has(diff)) {
        seenDiffs.add(diff);
        diffViews++;
        if (!ready) unobservedDiffs.add(diff);
      }
      return component;
    } };
  });

  let pending: Sample[] = [];
  let timer: ReturnType<typeof setInterval> | undefined;
  let readinessTimer: ReturnType<typeof setInterval> | undefined;
  let snapshot: (() => void) | undefined;
  let restore: (() => void) | undefined;
  const flush = () => {
    if (!pending.length) return;
    appendFileSync(out, pending.map((sample) => JSON.stringify(sample)).join("\n") + "\n");
    pending = [];
  };

  pi.on("session_start", (_event, ctx) => {
    ctx.ui.setWidget("scroll-benchmark-probe", (host) => {
      const tui = host as unknown as FullscreenTui;
      const widget = { render: () => [], invalidate() {} };
      if (restore) return widget;
      if (typeof tui.doRender !== "function" || typeof tui.invalidate !== "function" ||
          typeof tui.requestRender !== "function" || typeof tui.requestImmediateRender !== "function" ||
          typeof tui.routeWheel !== "function" ||
          typeof tui.contentChanged !== "boolean" || typeof tui.altScreenActive !== "boolean" || typeof tui.stopped !== "boolean") {
        publish({ error: "Pi fullscreen TUI does not expose the expected render hooks" });
        return widget;
      }

      const { doRender, invalidate, requestRender, requestImmediateRender } = tui;
      const wheelLines = { wheel_up: 0, wheel_down: 0 };
      let routingWheel = false;
      let wheelError: string | undefined;
      const recordWheelError = (message: string) => { wheelError ??= message; };
      let primary: PrimaryScrollView | undefined;
      let restoreScroll: (() => void) | undefined;
      let scrollRange: number | null = null, scrollRangeRevision = 0;
      let projection: ReturnType<typeof sampleProjection> | undefined;
      function observeScrollRange() {
        const range = maxScrollTop(tui.currentLayout?.primaryScrollView);
        if (range !== scrollRange) { scrollRange = range; scrollRangeRevision++; }
      }
      function observeWheelInput(view: PrimaryScrollView) {
        // Wrap the live router after session_start so we observe Starline's
        // prototype patch as well as Pi's wheel routing, without bypassing either.
        const { routeWheel } = tui;
        tui.routeWheel = function (event, delta) {
          routingWheel = true;
          try { routeWheel.call(this, event, delta); }
          finally { routingWheel = false; }
        };
        const { scrollBy } = view;
        view.scrollBy = function (lines) {
          if (!routingWheel) return scrollBy.call(this, lines);
          wheelLines[lines < 0 ? "wheel_up" : "wheel_down"] += Math.abs(lines);
          return busy ? checkedWheelScroll(this, scrollBy, lines, recordWheelError) : scrollBy.call(this, lines);
        };
        restoreScroll = () => { view.scrollBy = scrollBy; tui.routeWheel = routeWheel; };
      }
      let requesting = false;
      function noteRequest(hook: string) {
        const at = Date.now();
        if (!stacks) { pending.push(["request", at]); return; }
        const stack = (new Error().stack ?? "").split("\n").slice(3, 7).map((line) => line.trim()
          .replace(/^at /, "")
          .replace(/(?:file:\/\/)?[^ ()]*\/(pi-slate\/extensions\/|dist\/bundle\/chunks\/)/g, "$1"));
        pending.push(["request", at, `${hook}: ${stack.join(" < ")}`]);
      }
      tui.requestRender = function (force) {
        noteRequest("requestRender");
        requesting = true;
        try { requestRender.call(this, force); }
        finally { requesting = false; }
      };
      tui.requestImmediateRender = function () {
        // requestRender(true) delegates here; count the original request once.
        if (!requesting) noteRequest("requestImmediateRender");
        if (!ready) lastStartupActivity = Date.now();
        requestImmediateRender.call(this);
      };
      tui.invalidate = function () {
        // Pi 1.6's offline init finishes its all-language preload by invalidating
        // the live TUI after the initial transcript render. Sidebar ticks only requestRender().
        if (!ready) {
          if (sawHeading) hostHighlightSettled = true;
          lastStartupActivity = Date.now();
        }
        invalidate.call(this);
      };
      tui.doRender = function () {
        if (this.stopped || !this.altScreenActive) { doRender.call(this); return; }
        const content = this.contentChanged;
        const started = performance.now();
        doRender.call(this);
        const elapsed = performance.now() - started;
        pending.push(["frame", Date.now(), content, elapsed]);
        if (ready) observeScrollRange();
        if (!sawHeading && this.currentLayout?.lines.some((line) => line.includes(HEADING))) {
          sawHeading = true;
          lastStartupActivity = Date.now();
        }
      };
      snapshot = () => {
        if (wheelError) { publish({ error: wheelError }); return; }
        if (ready) {
          const view = tui.currentLayout?.primaryScrollView;
          if (!view?.primary || typeof view.scrollBy !== "function" || (primary && primary !== view)) {
            publish({ error: "The primary transcript ScrollView is missing or changed during the benchmark" });
            return;
          }
          if (!projection) {
            try { projection = sampleProjection(tui); }
            catch (error) { publish({ error: String(error) }); return; }
          }
          if (!primary) { primary = view; observeWheelInput(view); }
          observeScrollRange();
        }
        if (busy && stagePath) busy.advance(Number(readFileSync(stagePath, "utf8")));
        if (busy?.state.error) { publish({ error: busy.state.error }); return; }
        publish({ ...inspect(tui, diffViews), ready, diffViews, pendingDiffs, hostHighlightSettled, wheelLines,
          scrollRangeRevision, busy: busy?.state, chat_projection: projection });
      };
      process.on("SIGUSR2", snapshot);
      readinessTimer = setInterval(() => {
        observeHighlightJobs();
        ready = sawHeading && hostHighlightSettled && pendingDiffs === 0 && Date.now() - lastStartupActivity >= quietMs;
        snapshot?.();
        if (ready) { unobservedDiffs.clear(); clearInterval(readinessTimer); }
      }, 100);
      readinessTimer.unref();
      restore = () => {
        restoreScroll?.();
        Object.assign(tui, { doRender, invalidate, requestRender, requestImmediateRender });
      };
      timer = setInterval(flush, 250);
      timer.unref();
      return widget;
    }, { placement: "belowEditor" });
  });

  pi.on("session_shutdown", () => {
    clearInterval(timer);
    clearInterval(readinessTimer);
    unobservedDiffs.clear();
    if (snapshot) process.off("SIGUSR2", snapshot);
    restore?.();
    restore = undefined;
    flush();
  });
}
