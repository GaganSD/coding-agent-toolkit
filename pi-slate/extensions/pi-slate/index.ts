import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  getAgentDir,
  VERSION,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type KeybindingsManager,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  type EditorTheme,
  type KeyId,
  type TUI,
} from "@earendil-works/pi-tui";
import { chromePaint, ComposerEditor, composerPaddingX } from "./composer.ts";
import { requestNecessaryRender } from "./render-request.ts";
import { copyWithFeedback } from "./copy-feedback.ts";
import { ComposerSelectionController } from "./composer-selection.ts";
import { installConversationBridge } from "./conversation-bridge.ts";
import { installImagePlaceholders } from "./image-placeholders.ts";
import { installExitCommand } from "./exit.ts";
import { installTemplatePicker } from "./template-picker.ts";
import { installDiff } from "./diff.ts";
import { installRead } from "./read.ts";
import { installToolStyle } from "./tool-style.ts";
import { ToolGroups } from "./tool-groups.ts";
import { GitBranchPoller } from "./git-branch.ts";
import { has, parseSurfaceConfig, SURFACES, type SessionLabel, type SidebarStyle, type SurfaceConfig } from "./surfaces.ts";
import { Sidebar } from "./sidebar.ts";
import { commandResources, parseSidebarFolds, sidebarMessageCounts, sidebarText, sidebarUsage, SidebarMcpFiles, SidebarSkills, type SidebarFolds, type SidebarResources } from "./sidebar-data.ts";
import { inspectSidebarText } from "./sidebar-inspector.ts";
import { SlateDiagnostics } from "./diagnostics.ts";
import { TurnCompletion } from "./turn-completion.ts";
import { ContextUsageCache } from "./context-usage.ts";
import { branchPerf } from "./perf-stats.ts";
import { estimateAssistantTokens, TokenRateTracker } from "./token-rate.ts";
import { createWordPicker } from "./working-words.ts";
import { isProgressStyle, PROGRESS_STYLES, setProgressStyle, setWaveActive, type ProgressStyle } from "./working-wave.ts";
import { formatLiveThinking, ThinkingFoldTracker } from "./thinking-fold.ts";
import { HiddenThinkingLabel } from "./hidden-thinking-label.ts";
import {
  decorateThinkingRows as paintThinkingRows,
  HIDDEN_THINKING_LABEL,
  ThinkingDurations,
  thinkingRowsKey,
  type ThinkingView,
} from "./thinking-label.ts";
import {
  type LogoStyle,
  formatFocusedContextResources,
  formatFocusedContextTokens,
  modelStatusLabel,
  parseMessageLength,
  parseMessageLengthArg,
  parseSidebarPercent,
  parseSidebarWidthArg,
  resolveMessageLength,
  messageLengthMessage,
  SLATE_VERSION,
  SIDEBAR_PERCENT_DEFAULT,
  SIDEBAR_PERCENT_MEDIUM,
  SIDEBAR_PERCENT_NARROW,
  SIDEBAR_PERCENT_WIDE,
  MESSAGE_LENGTH_DEFAULT,
  type ModelDisplay,
  SLATE_ISSUES_URL,
} from "./layout.ts";
import { SlateHeader } from "./header.ts";
import { openExternalArgs } from "./bug.ts";
import { ChatSurface, findChatContainer, layoutRootOf } from "./chat-surface.ts";
import { persistTheme, SLATE_NATIVE_THEME } from "./install-defaults.ts";
import { slateTheme } from "./themes.ts";
import { ensureUserTheme, installUserThemes } from "./user-theme.ts";
import { selectSlateTheme, themeInteraction } from "./theme-selector.ts";
import { classifyKey, effectiveShortcutKeys, isComposerAction, loadShortcutKeys, loadShortcuts, mergeShortcuts, SHORTCUT_ACTIONS, shortcutKey, shortcutLabel, shortcutStatus, type ShortcutActionId, type SlateShortcuts } from "./shortcuts.ts";
import { openShortcutsPanel, ShortcutsPanel } from "./shortcuts-panel.ts";
import { valueSetting } from "./panel-focus.ts";
import { PICKER_OVERLAY } from "./picker-frame.ts";
import { SettingsPanel, SURFACES_SECTION, type SettingsRow } from "./settings-panel.ts";
import { createCalloutPalette, decorateCallouts } from "./callouts.ts";

const SLATE_USAGE = "Usage: /slate [settings]";
const ON_OFF = [[true, "On"], [false, "Off"]] as const;
const PROGRESS_LABELS: Record<ProgressStyle, string> = {
  waves: "Waves",
  "dna-helix": "DNA helix",
  snake: "Snake",
  "cylon-scanner": "Cylon scanner",
};

type SlateConfig = SurfaceConfig & {
  density: "comfortable" | "compact";
  sidebarPercent?: number;
  sidebarStyle?: SidebarStyle;
  sidebarTokenDetails: boolean;
  sessionLabel?: SessionLabel;
  focused?: boolean;
  messageLength?: number | "all";
  modelDisplay?: ModelDisplay;
  showPid?: boolean;
  logo?: LogoStyle;
  progress?: ProgressStyle;
  toolStyle?: "default" | "claudecode";
  /** "compatible" styles tool cards without registering read/edit/write. Read once at startup. */
  toolCardMode?: "compatible";
  effortBorderColor?: boolean;
  shortcuts?: SlateShortcuts;
  sidebarSections: SidebarFolds;
};

type MarkdownTransformerHost = {
  registerMarkdownTransformer?: (
    transformer: (markdown: string, context: { messageType: string; isStreaming: boolean; availableWidth: number }) => string,
    options?: { messageTypes?: readonly string[] },
  ) => void;
};

function loadMessageLength(value: unknown): number | "all" | undefined {
  if (value === "all") return "all";
  return parseMessageLength(value);
}

function loadModelDisplay(value: unknown): ModelDisplay | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const raw = value as Partial<ModelDisplay>;
  const display: ModelDisplay = {};
  if (Array.isArray(raw.stripPrefixes)) {
    const prefixes = raw.stripPrefixes.filter((p): p is string => typeof p === "string" && p.length > 0);
    if (prefixes.length > 0) display.stripPrefixes = prefixes;
  }
  if (typeof raw.providerAliases === "object" && raw.providerAliases !== null) {
    const aliases: Record<string, string> = {};
    for (const [key, alias] of Object.entries(raw.providerAliases)) {
      if (typeof alias === "string" && alias.length > 0) aliases[key] = alias;
    }
    if (Object.keys(aliases).length > 0) display.providerAliases = aliases;
  }
  if (raw.providerSuffix === true) display.providerSuffix = true;
  return Object.keys(display).length > 0 ? display : undefined;
}

function loadConfig(configPath: string) {
  let text: string | undefined;
  try { text = readFileSync(configPath, "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") text = ""; }
  return parseConfig(text);
}

function parseConfig(text: string | undefined): { config: SlateConfig; raw: Record<string, unknown>; error?: string } {
  const parsed = parseSurfaceConfig(text);
  const value = parsed.value as Record<string, unknown> & SurfaceConfig;
  const sidebarPercent = parseSidebarPercent(value.sidebarPercent);
  const messageLength = loadMessageLength(value.messageLength);
  const modelDisplay = loadModelDisplay(value.modelDisplay);
  const shortcuts = loadShortcuts(value.shortcuts);
  return {
    raw: parsed.ok && text !== undefined ? JSON.parse(text) as Record<string, unknown> : value,
    config: {
      version: value.version,
      surfaces: value.surfaces,
      composerMetadata: value.composerMetadata,
      density: value.density === "compact" ? "compact" : "comfortable",
      ...(sidebarPercent === undefined ? {} : { sidebarPercent }),
      ...(value.sidebarStyle === "compact" || value.sidebarStyle === "default" ? { sidebarStyle: value.sidebarStyle } : {}),
      sidebarTokenDetails: value.sidebarTokenDetails === true,
      ...(value.sessionLabel === "id" || value.sessionLabel === "name" || value.sessionLabel === "off" ? { sessionLabel: value.sessionLabel } : {}),
      focused: value.focused !== false,
      ...(messageLength === undefined ? {} : { messageLength }),
      ...(modelDisplay === undefined ? {} : { modelDisplay }),
      showPid: value.showPid === true,
      effortBorderColor: value.effortBorderColor === true,
      ...(value.logo === "minimal" || value.logo === "original" ? { logo: value.logo } : {}),
      ...(value.toolStyle === "default" ? { toolStyle: "default" as const } : {}),
      ...(value.toolCardMode === "compatible" ? { toolCardMode: "compatible" as const } : {}),
      ...(isProgressStyle(value.progress) ? { progress: value.progress } : {}),
      ...(shortcuts === undefined ? {} : { shortcuts }),
      sidebarSections: parseSidebarFolds(value.sidebarSections),
    },
    ...(!parsed.ok ? { error: parsed.error } : {}),
  };
}

type ConfigPatch = Partial<SlateConfig> | ((raw: Record<string, unknown>) => Record<string, unknown> | string);

function widthMessage(percent: number | undefined): string {
  if (percent === undefined) return "Sidebar width reset to default";
  if (percent === SIDEBAR_PERCENT_NARROW) return "Sidebar width set to minimum";
  return `Sidebar width set to ${percent}%`;
}

class SlateFooter implements Component {
  invalidate(): void {}
  render(): string[] { return []; }
}

export default function piSlate(pi: ExtensionAPI): void {
  const agentDir = getAgentDir();
  const configPath = join(agentDir, "pi-slate.json");
  const loaded = loadConfig(configPath);
  let config = loaded.config;
  const saveConfig = (patch: ConfigPatch): string | undefined => {
    const latest = loadConfig(configPath);
    if (latest.error) return latest.error;
    const changes = typeof patch === "function" ? patch(latest.raw) : patch;
    if (typeof changes === "string") return changes;
    const raw: Record<string, unknown> = { ...latest.raw, ...changes };
    delete raw.footer;
    const text = `${JSON.stringify(raw, null, 2)}\n`;
    const temporaryPath = `${configPath}.${process.pid}.tmp`;
    // Synchronous read/rename narrows but does not eliminate races between Pi processes.
    writeFileSync(temporaryPath, text, "utf8");
    renameSync(temporaryPath, configPath);
    config = parseConfig(text).config;
  };
  setProgressStyle(config.progress ?? "waves");
  // Runtime ownership is fixed until /reload, even when a command saves a new set.
  const selected = [...config.surfaces];
  const owns = (surface: typeof selected[number]): boolean => has(selected, surface);
  const diagnostics = new SlateDiagnostics();
  // Also fixed until /reload. Compatible mode never registers tools, whatever toolStyle says.
  const compatibleCards = owns("tool-cards") && config.toolCardMode === "compatible";
  const requestedClaudeTools = owns("tool-cards") && (compatibleCards || config.toolStyle !== "default");
  const retained = compatibleCards ? "Unstyled cards retained and no tools registered" : "Slate default cards retained";
  let claudeTools = false;
  let rendererFailed = false;
  if (owns("tool-cards")) {
    if (!compatibleCards) installDiff(pi);
    if (requestedClaudeTools && typeof pi.registerToolRenderer === "function") {
      claudeTools = diagnostics.attempt("tool-style", `${retained}; the optional renderer hook failed.`, () => { installToolStyle(pi); return true; }, () => false);
      rendererFailed = !claudeTools;
    }
    if (!claudeTools && !compatibleCards) installRead(pi);
  }
  const shortcutWarnings: string[] = [];
  const shortcutKeys = config.shortcuts ? loadShortcutKeys(agentDir) : undefined;
  const shortcutRuns = (id: ShortcutActionId): boolean => {
    const key = shortcutKey(config.shortcuts, id);
    return !!key && !!shortcutKeys && "key" in classifyKey(key, { keys: shortcutKeys, ownsEditor: owns("editor") });
  };
  const configuredShortcut = (id: ShortcutActionId): KeyId | undefined => {
    const key = shortcutKey(config.shortcuts, id);
    if (!key || !shortcutKeys) return;
    const result = classifyKey(key, { keys: shortcutKeys, ownsEditor: owns("editor") });
    if ("key" in result) return result.key;
    shortcutWarnings.push(`Skipped Slate shortcut ${id} (${shortcutLabel(key)}): ${shortcutStatus(result)}`);
  };
  if (owns("editor")) {
    installTemplatePicker(pi, "prompt", configuredShortcut("prompts"));
    installTemplatePicker(pi, "skill", configuredShortcut("skills"));
  }
  installExitCommand(pi);
  const sidebar = new Sidebar();
  const images = owns("editor") ? installImagePlaceholders(pi, owns("sidebar") ? sidebar : undefined, () => editorActive()) : undefined;
  const selection = new ComposerSelectionController();
  const skills = new SidebarSkills();
  const mcpFiles = new SidebarMcpFiles();
  let resources: SidebarResources = { skills: [], commands: [], prompts: [], mcp: [] };
  let sessionStartedAt = 0;
  let turnStartedAt: number | undefined;
  let lastTurnMs: number | null = null;
  let dashboardClock: ReturnType<typeof setInterval> | undefined;
  let branchFacts: { leaf?: string | null; counts: ReturnType<typeof sidebarMessageCounts>; usage: ReturnType<typeof sidebarUsage>; perf: ReturnType<typeof branchPerf> } | undefined;
  let inspectingSidebar = false;
  let sidebarYielded = false;
  let sessionEpoch = 0;
  let pendingShortcutReload: Promise<void> | undefined;
  const openShortcutPanels = new Set<AbortController>();
  let panelsClosed: (() => void) | undefined;
  const wakeShortcutReload = () => {
    const wake = panelsClosed;
    panelsClosed = undefined;
    wake?.();
  };
  const invalidateSession = () => {
    sessionEpoch += 1;
    pendingShortcutReload = undefined;
    for (const panel of openShortcutPanels) panel.abort();
    openShortcutPanels.clear();
    wakeShortcutReload();
  };
  let currentContext: ExtensionContext | undefined;
  let cachedTheme: Theme | undefined;
  // Every ctx accessor throws once the host replaces or reloads the session. Render
  // loops, timers, and microtasks outlive that handoff, so probe before use and treat
  // a stale ctx as absent rather than crashing the host on a captured reference.
  const liveContext = (): ExtensionContext | undefined => {
    const ctx = currentContext;
    if (!ctx) return undefined;
    try { void ctx.mode; } catch {
      currentContext = undefined;
      return undefined;
    }
    return ctx;
  };
  const liveTheme = (): Theme | undefined => {
    const ctx = liveContext();
    if (ctx) cachedTheme = ctx.ui.theme;
    return cachedTheme;
  };
  const markdownHost = pi as unknown as MarkdownTransformerHost;
  if (typeof markdownHost.registerMarkdownTransformer === "function") {
    markdownHost.registerMarkdownTransformer((markdown, context) => {
      const ctx = liveContext();
      if (!ctx || ctx.mode !== "tui") return markdown;
      return decorateCallouts(markdown, createCalloutPalette(ctx.ui.theme), context.availableWidth);
    }, { messageTypes: ["assistant"] });
  }
  let activeEditor: ComposerEditor | undefined;
  let gitBranch: string | null = null;
  let activeTui: TUI | undefined;
  let editorFactory: Parameters<ExtensionContext["ui"]["setEditorComponent"]>[0];
  const editorActive = (): boolean => {
    const ctx = liveContext();
    return owns("editor") && ctx !== undefined && ctx.mode === "tui"
      && (typeof ctx.ui.getEditorComponent !== "function" || ctx.ui.getEditorComponent() === editorFactory);
  };
  let conversations: ReturnType<typeof installConversationBridge> | undefined;
  let chatSurface: ChatSurface | undefined;
  let groupPainter: ToolGroups | undefined;
  const tokenRate = new TokenRateTracker();
  const thinkingDurations = new ThinkingDurations();
  const hiddenThinkingLabel = new HiddenThinkingLabel();
  const thinkingFold = new ThinkingFoldTracker({
    onChange: () => syncThinkingStatus(),
    onComplete: ({ thinking, elapsedMs }) => thinkingDurations.record(thinking, elapsedMs),
  });
  const branch = new GitBranchPoller(pi, (next) => {
    gitBranch = next;
    if (activeTui && activeEditor && editorActive() && activeEditor.needsBranchRepaint()) return requestNecessaryRender(activeTui);
  });
  const contextUsage = new ContextUsageCache();
  let contextEdge: { percent: number | null; window: number | null; estimated: boolean; resources: string } = {
    percent: null, window: null, estimated: false, resources: formatFocusedContextResources(null, false, 0),
  };
  let requestRender = (_force = false) => {};
  let contextRepaintPending = false;
  const updateContextEdge = (next: Pick<typeof contextEdge, "percent" | "window" | "estimated">): void => {
    const label = formatFocusedContextResources(next.percent, next.estimated, resources.mcp.filter(server => server.enabled === true).length);
    contextRepaintPending ||= label !== contextEdge.resources;
    contextEdge = { ...next, resources: label };
    if (!contextRepaintPending || !activeTui || !activeEditor) return;
    try {
      if (editorActive()) contextRepaintPending = activeEditor.needsContextRepaint() && !requestNecessaryRender(activeTui);
    } catch { /* Keep the check pending if the host is temporarily unavailable. */ }
  };

  const thinkingRowState = () => ({ active: thinkingFold.active(), durations: thinkingDurations });
  const decorateThinkingRows = (component: Component, rows: readonly string[]): readonly string[] | undefined => {
    try {
      const view = component as ThinkingView;
      const state = thinkingRowState();
      if (!thinkingRowsKey(view, state)) return rows;
      const theme = liveTheme();
      if (!theme) return undefined;
      const decorated = paintThinkingRows(view, rows, {
        ...state,
        styledLabel: theme.italic(theme.fg("thinkingText", HIDDEN_THINKING_LABEL)),
      });
      // A theme change can leave the native row and styled needle temporarily out of sync.
      return decorated === rows ? undefined : decorated;
    } catch { return undefined; }
  };
  const thinkingDecorationKey = (component: Component): string => thinkingRowsKey(component as ThinkingView, thinkingRowState());
  const groupingActive = () => diagnostics.active("tool-groups", "tool grouping ready");

  const syncVisibleMessages = (): void => {
    const ctx = liveContext();
    if ((!owns("transcript") && !claudeTools) || ctx?.mode !== "tui") {
      hiddenThinkingLabel.sync(undefined);
      return;
    }
    const feature = owns("transcript") ? "transcript" : "tool-groups";
    diagnostics.attempt(feature, "Native chat retained; the optional chat adapter failed.", () => {
      const chat = findChatContainer(layoutRootOf(activeTui));
      if (chatSurface?.container !== chat) { chatSurface?.dispose(); chatSurface = undefined; }
      if (!chat) return;
      const options = {
        limit: owns("transcript") ? resolveMessageLength(config.messageLength) : Number.POSITIVE_INFINITY,
        groups: groupPainter,
        decorate: decorateThinkingRows,
        active: () => {
          const ctx = liveContext();
          return Boolean(ctx && typeof ctx.isIdle === "function" && !ctx.isIdle());
        },
        onGroupingFaultChange: (faulted: boolean) => {
          if (faulted) diagnostics.fallback("tool-groups", "Native cards shown while grouping recovers; repeated faults briefly delay retries.");
          else groupingActive();
        },
      };
      if (chatSurface) chatSurface.update(options);
      else chatSurface = new ChatSurface(chat, options);
    }, () => { chatSurface?.dispose(); chatSurface = undefined; });
    hiddenThinkingLabel.sync(ctx.ui, chatSurface ? HIDDEN_THINKING_LABEL : undefined);
    if (owns("transcript")) {
      if (chatSurface) diagnostics.active("transcript", "message window mounted");
      else diagnostics.fallback("transcript", "Native transcript retained; no compatible fullscreen chat surface.");
    }
    if (claudeTools) {
      if (!chatSurface || !groupPainter) diagnostics.fallback("tool-groups", "Ungrouped cards retained; no compatible chat surface.");
      else if (!chatSurface.groupingFaulted) groupingActive();
    }
  };

  // A selected split allocates header width; unavailable sidebar hosts stay full-width.
  const columnWidth = (width: number): number => width;

  const syncSidebar = (ctx: ExtensionContext): void => {
    if (ctx.mode !== "tui" || !ctx.sessionManager || (!owns("sidebar") && !owns("editor")) || (sidebarYielded && !editorActive())) return;
    const { tokens, percent, contextWindow, estimated } = contextUsage.get(ctx);
    if (owns("sidebar") && !sidebarYielded) {
      const leaf = ctx.sessionManager.getLeafId?.();
      if (!branchFacts || leaf === undefined || leaf !== branchFacts.leaf) {
        const entries = ctx.sessionManager.getBranch();
        branchFacts = { leaf, counts: sidebarMessageCounts(entries), usage: sidebarUsage(entries),
          perf: branchPerf(entries) };
      }
      const rate = tokenRate.rate(), model = ctx.model;
      sidebar.setSession({
        id: ctx.sessionManager.getSessionId?.() ?? "",
        name: ctx.sessionManager.getSessionName?.(),
        pid: process.pid, cwd: ctx.cwd, model: modelStatusLabel(model, config.modelDisplay), thinking: ctx.thinkingLevel ?? "—",
        usingOAuth: model ? ctx.modelRegistry.isUsingOAuth?.(model) : undefined,
        tokens, percent, contextWindow, estimated,
        rate: rate > 0 ? rate : null, startedAt: sessionStartedAt, lastTurnMs, turnStartedAt: turnStartedAt ?? null,
        working: typeof ctx.isIdle === "function" && !ctx.isIdle(), ...branchFacts.counts, usage: branchFacts.usage,
        perf: branchFacts.perf,
      });
    }
    updateContextEdge({ percent, window: contextWindow, estimated });
  };
  const refreshResources = (ctx: ExtensionContext): void => {
    if (ctx.mode !== "tui" || !ctx.sessionManager || (!owns("sidebar") && !owns("editor")) || (sidebarYielded && !editorActive())) return;
    const catalog = diagnostics.attempt("command-catalog", "Previous command catalog retained; the host catalog could not be read.", () => {
      const commands = pi.getCommands();
      const catalog = commandResources(commands);
      skills.discoverCommands(commands);
      diagnostics.active("command-catalog", "catalog available");
      return catalog;
    }, () => resources);
    const mcp = diagnostics.attempt("mcp-catalog", "Previous MCP declarations retained; the catalog could not be read. Use /mcp for live status.", () => {
      const registered = typeof pi.getMcpServers === "function" ? pi.getMcpServers() : [];
      const snapshot = mcpFiles.snapshot(getAgentDir(), ctx.cwd, typeof ctx.isProjectTrusted === "function" && ctx.isProjectTrusted(), registered);
      if (snapshot.mcpError) diagnostics.fallback("mcp-catalog", `${snapshot.mcpError}. Check global mcp.json and trusted .pi/mcp.json; use /mcp for validation.`);
      else diagnostics.active("mcp-catalog", "configuration loaded");
      return snapshot;
    }, () => ({ mcp: resources.mcp, ...(resources.mcpError ? { mcpError: resources.mcpError } : {}) }));
    resources = { commands: catalog.commands, prompts: catalog.prompts, skills: skills.snapshot(), ...mcp };
    if (owns("sidebar") && !sidebarYielded) sidebar.setResources(resources);
    updateContextEdge(contextEdge);
  };
  const stopDashboard = (): void => {
    clearInterval(dashboardClock); dashboardClock = undefined;
  };
  const inspect = (ctx: ExtensionContext, title: string, text: string): void => {
    if (inspectingSidebar || ctx.mode !== "tui") return;
    inspectingSidebar = true;
    void inspectSidebarText(ctx, sidebarText(title), text).catch(() => { try { ctx.ui.notify("Sidebar details unavailable", "warning"); } catch { /* Session UI may be gone. */ } })
      .finally(() => { inspectingSidebar = false; });
  };
  if (owns("sidebar")) {
    pi.on("resources_discover", () => {
      if (liveContext()?.mode === "tui") queueMicrotask(() => {
        diagnostics.attempt("resource-refresh", "Could not refresh resources; Slate will retry on the next discovery.", () => {
          const ctx = liveContext();
          if (ctx?.mode !== "tui") return;
          refreshResources(ctx);
          diagnostics.active("resource-refresh", "resources refreshed");
        }, () => {}, { retry: true });
      });
    });
  }

  const install = (ctx: ExtensionContext): void => {
    try { chatSurface?.dispose(); }
    finally { chatSurface = undefined; hiddenThinkingLabel.sync(undefined); }
    groupPainter = claudeTools ? new ToolGroups(liveTheme, undefined, decorateThinkingRows, thinkingDecorationKey) : undefined;
    diagnostics.reset();
    thinkingDurations.clear();
    if (requestedClaudeTools) {
      if (claudeTools) diagnostics.active("tool-style", "renderer installed");
      else diagnostics.fallback("tool-style", `${retained}; the optional renderer hook ${rendererFailed ? "failed" : "is unavailable"}.`);
    }
    invalidateSession(); sidebarYielded = false;
    const mountedEpoch = sessionEpoch;
    currentContext = ctx;
    if (ctx.mode === "tui") {
      cachedTheme = ctx.ui.theme;
      if (!installUserThemes(ctx.ui.theme.name)) {
        diagnostics.fallback("theme-fallback", "No fallback theme copy could be written; removing pi-slate may leave the selected theme unloadable.");
      }
    }
    const mountedContext = (): ExtensionContext | undefined =>
      mountedEpoch === sessionEpoch ? liveContext() : undefined;
    const notify = (message: string, type: "info" | "warning" | "error"): void => {
      mountedContext()?.ui.notify(message, type);
    };
    conversations?.dispose();
    conversations = ctx.mode === "tui" && owns("editor") ? installConversationBridge(pi, {
      context: liveContext,
      editor: () => editorActive() ? activeEditor : undefined,
      tui: () => activeTui,
      canMount: () => owns("sidebar") && sidebar.splitActive && typeof (activeTui as TUI & { getFocusedComponent?: unknown })?.getFocusedComponent === "function",
      workspaceFocus: component => sidebar.ownsFocus(component),
      replaceChat: view => sidebar.replaceChat(view),
    }) : undefined;
    thinkingFold.stop();
    tokenRate.dispose();
    workingWord = undefined;
    setWaveActive(false);
    if (loaded.error) {
      diagnostics.fallback("configuration", "Slate surfaces disabled because pi-slate.json could not be read or parsed. File preserved; repair it and /reload.");
      ctx.ui.notify(loaded.error, "warning");
    }
    if (ctx.mode !== "tui") return;
    if (compatibleCards) {
      diagnostics.active("tool-ownership", "compatible mode: no tools registered by Slate");
    } else if (owns("tool-cards")) {
      // Only check tools Slate registers. Claude mode styles the native read
      // renderer without owning its registration, so native read is not a loss.
      diagnostics.attempt("tool-ownership", "Host registrations retained; tool ownership could not be inspected.", () => {
        const registeredCards = claudeTools ? ["edit", "write"] : ["edit", "write", "read"];
        const lost = pi.getAllTools().filter((tool) => registeredCards.includes(tool.name)
          && resolve(tool.sourceInfo.path) !== fileURLToPath(import.meta.url));
        if (lost.length) diagnostics.fallback("tool-ownership", `Host registrations retained for ${lost.map((tool) => tool.name).join(", ")}; first registration wins.`);
        else diagnostics.active("tool-ownership", "Slate tools registered");
      }, () => {});
    }
    if (owns("editor")) branch.start(ctx.cwd);
    sessionStartedAt = Date.now(); turnStartedAt = undefined; lastTurnMs = null; branchFacts = undefined;
    contextUsage.reset();
    contextRepaintPending = false;
    if (owns("editor") || owns("sidebar")) {
      skills.reset([]);
      skills.restore(ctx.sessionManager.getBranch(), ctx.cwd);
      refreshResources(ctx);
      tokenRate.setOnChange(() => { if (thinkingFold.elapsedMs() !== null) syncThinkingStatus(); });
      syncSidebar(ctx);
    }

    if (owns("sidebar")) {
      stopDashboard();
      sidebar.reset();
      sidebar.setThemeProvider(liveTheme);
      sidebar.setFolds(config.sidebarSections);
      sidebar.setResources(resources);
      sidebar.setStyle(config.sidebarStyle);
      sidebar.setTokenDetails(config.sidebarTokenDetails);
      sidebar.setSessionLabel(config.sessionLabel);
      sidebar.setPreferredWidth(config.sidebarPercent);
      sidebar.setHidden(config.focused === true);
      sidebar.setActions({
        persistFold: (section, expanded) => {
          if (!mountedContext()) return undefined;
          try {
            const warning = saveConfig(raw => {
              const previous = raw.sidebarSections;
              const sections = previous && typeof previous === "object" && !Array.isArray(previous) ? previous : {};
              return { sidebarSections: { ...sections, [section]: expanded } };
            });
            if (warning) { notify(warning, "warning"); return undefined; }
            return config.sidebarSections;
          } catch { notify("Could not save sidebar sections", "error"); return undefined; }
        },
        inspect: (title, text) => {
          const target = mountedContext();
          if (target) inspect(target, title, text);
        },
        persistWidth: (percent) => {
          if (!mountedContext()) return;
          try {
            const warning = saveConfig({ sidebarPercent: percent });
            if (warning) notify(warning, "warning");
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            notify(`Could not save sidebar width: ${message}`, "error");
          }
        },
        copy: (text) => {
          const target = mountedContext();
          if (target) void copyWithFeedback(activeTui, notify, text);
        },
        openFile: (filePath) => {
          const context = mountedContext();
          if (!context) return;
          void openExternal(resolve(context.cwd, filePath)).then(opened => {
            if (!opened) notify("Could not open file", "error");
          });
        },
      });
      syncSidebar(ctx);
    }
    // belowEditor has no host leading spacer. This factory renders exactly zero rows.
    // It is a TUI handle, not a chrome owner or application bootstrap header.
    if (owns("sidebar") || owns("transcript") || claudeTools) {
      diagnostics.attempt("surface-host", "Native UI retained; the optional surface handle could not be mounted.", () => ctx.ui.setWidget("pi-slate:surface-host", (tui, theme) => {
        activeTui = tui;
        requestRender = (force = false) => tui.requestRender(force);
        queueMicrotask(() => { if (mountedContext()) syncVisibleMessages(); });
        if (owns("sidebar")) {
          const attached = diagnostics.attempt("sidebar", "Native layout retained; the optional sidebar adapter failed.", () => {
            sidebar.attach(tui, theme, () => {
              sidebarYielded = true; stopDashboard();
              diagnostics.fallback("sidebar", "Native layout retained after a later layout owner replaced Slate.");
            }, () => diagnostics.fault("sidebar-view", "Sidebar remains live with full redraws after a view-only redraw failed."));
            return sidebar.splitActive;
          }, () => { sidebar.dispose(); return false; });
          if (attached) diagnostics.active("sidebar", "sidebar mounted");
          else diagnostics.fallback("sidebar", "Native layout retained; sidebar needs a compatible fullscreen viewport.");
          if (attached && !dashboardClock) {
            let ticks = 0, refreshFaulted = false;
            dashboardClock = setInterval(() => {
              diagnostics.attempt("dashboard", "A dashboard refresh failed; Slate will retry on the next tick.", () => {
                const ctx = liveContext();
                if (!ctx || ctx.mode !== "tui" || !sidebar.splitActive) return;
                if (++ticks % 5 === 0) { refreshResources(ctx); syncSidebar(ctx); }
                else if (ctx.sessionManager.getLeafId() !== branchFacts?.leaf) syncSidebar(ctx);
                sidebar.tick();
                if (refreshFaulted) {
                  diagnostics.active("dashboard", "dashboard refresh running");
                  refreshFaulted = false;
                }
              }, () => { refreshFaulted = true; }, { retry: true });
            }, 1000);
            dashboardClock.unref?.();
          }
        }
        return { render: () => [], invalidate() {} };
      }, { placement: "belowEditor" }), () => {});
    }
    if (owns("header")) {
      ctx.ui.setHeader((tui, theme) => {
        requestRender = (force = false) => tui.requestRender(force);
        diagnostics.active("session-notices", "native notices retained");
        return new SlateHeader(theme, liveContext, columnWidth, () => {
          const ctx = liveContext();
          return {
            version: VERSION,
            model: ctx ? modelStatusLabel(ctx.model, config.modelDisplay) : "",
            thinking: ctx?.thinkingLevel ?? "",
          };
        }, () => config.logo ?? "minimal");
      });
    }
    if (owns("footer")) ctx.ui.setFooter(() => new SlateFooter());
    if (owns("editor")) {
      editorFactory = (tui: TUI, editorTheme: EditorTheme, keybindings: KeybindingsManager) => {
        const tuiChanged = Boolean(activeTui && activeTui !== tui);
        if (tuiChanged) conversations?.close();
        const previousDown = tuiChanged ? undefined : activeEditor?.onDownBoundary;
        activeTui = tui;
        selection.dispose();
        images?.detachEditor();
        const minimalEditorTheme: EditorTheme = {
          ...editorTheme,
          borderColor: chromePaint(ctx.ui.theme),
        };
        const metadata = (current: ExtensionContext) => ({
          project: basename(current.cwd) || current.cwd, branch: gitBranch,
          model: current.model, modelDisplay: config.modelDisplay, thinking: current.thinkingLevel,
          footer: config.composerMetadata, showPid: config.showPid === true, theme: current.ui.theme,
          effortBorderColor: config.effortBorderColor === true,
          paddingX: composerPaddingX(config.density),
          working: typeof current.isIdle === "function" && !current.isIdle(),
          workspaceHeader: owns("header"),
          dashboardVisible: sidebar.isVisible(tui.terminal.columns, tui.terminal.rows),
          ...(!sidebar.isVisible(tui.terminal.columns, tui.terminal.rows) ? { context: {
            tokens: formatFocusedContextTokens(contextEdge.percent, tokenRate.rate(), contextEdge.window), resources: contextEdge.resources,
          } } : {}),
        });
        let cachedMetadata = metadata(ctx);
        activeEditor = new ComposerEditor(
          tui,
          minimalEditorTheme,
          keybindings,
          () => {
            const ctx = liveContext();
            if (ctx) cachedMetadata = metadata(ctx);
            return cachedMetadata;
          },
          {
            paddingX: composerPaddingX(config.density),
            autocompleteMaxVisible: 8,
            embedWorkingStatus: true,
          },
        );
        if (previousDown) activeEditor.onDownBoundary = previousDown;
        // Images wrap first so composer-selection stays outermost: select-all
        // followed by backspace must clear the whole prompt before the atomic
        // image-token delete sees the keypress.
        const editor = activeEditor;
        images?.attachEditor(editor, () =>
          // A detached editor has no repaint left to deliver.
          activeEditor !== editor || !mountedContext() || !editorActive() || requestNecessaryRender(tui));
        // Only global bindings that actually register may take a key from a composer default.
        const composerShortcuts: SlateShortcuts = Object.fromEntries(SHORTCUT_ACTIONS
          .filter(({ id }) => isComposerAction(id) || shortcutRuns(id)).map(({ id }) => [id, config.shortcuts?.[id]]));
        selection.attach(activeEditor, {
          keys: {
            clear: effectiveShortcutKeys(composerShortcuts, "clear-prompt"),
            copy: effectiveShortcutKeys(composerShortcuts, "copy-prompt"),
            selectAll: effectiveShortcutKeys(composerShortcuts, "select-all"),
          },
          copy: (text) => mountedContext() ? copyWithFeedback(tui, notify, text) : Promise.resolve(),
          requestRender: () => tui.requestRender(),
          onPasteUnavailable: () => diagnostics.fault("paste-preview", "Native paste tokens retained; the undo-aware range adapter is unavailable."),
        });
        activeTui = tui;
        requestRender = (force = false) => tui.requestRender(force);
        return activeEditor;
      };
      ctx.ui.setEditorComponent(editorFactory);
    }
    requestRender(true);
  };

  const workingWords = createWordPicker();
  let workingWord: string | undefined;
  const syncThinkingStatus = (): void => {
    try {
      const ctx = liveContext();
      if (!ctx || !editorActive() || !workingWord || typeof ctx.ui.setWorkingMessage !== "function") return;
      const elapsed = thinkingFold.elapsedMs();
      const rate = tokenRate.rate();
      const label = elapsed === null ? workingWord : formatLiveThinking(workingWord, elapsed, rate > 0 ? rate : null);
      ctx.ui.setWorkingMessage(ctx.ui.theme.italic(label));
      requestRender();
    } catch {
      // A stale UI context must not turn the interval callback into an uncaught error.
      thinkingFold.stop();
    }
  };

  pi.on("session_start", (_event, ctx) => {
    install(ctx);
    if (ctx.mode === "tui") for (const warning of shortcutWarnings.splice(0)) ctx.ui.notify(warning, "warning");
  });
  pi.on("agent_start", (_event, ctx) => {
    currentContext = ctx;
    if (ctx.mode === "tui" && (owns("sidebar") || editorActive() || owns("transcript"))) {
      turnStartedAt = Date.now(); syncSidebar(ctx);
    }
    if (!editorActive()) return;
    thinkingFold.stop();
    if (activeEditor) {
      workingWord = undefined;
      setWaveActive(true); // Pi's working indicator already schedules frames.
      return;
    }
    workingWord = workingWords.next();
    syncThinkingStatus();
  });
  pi.on("agent_end", (_event, ctx) => {
    currentContext = ctx;
    thinkingFold.stop();
    setWaveActive(false);
    if (turnStartedAt !== undefined) {
      const finishedAt = Date.now();
      lastTurnMs = Math.max(0, finishedAt - turnStartedAt);
      turnStartedAt = undefined;
      if (ctx.mode === "tui") {
        const chat = findChatContainer(layoutRootOf(activeTui));
        chat?.addChild(new TurnCompletion(lastTurnMs, finishedAt, liveTheme));
        syncVisibleMessages();
        requestRender();
      }
    }
    syncSidebar(ctx);
  });
  pi.on("model_select", (_event, ctx) => {
    currentContext = ctx;
    syncSidebar(ctx);
  });
  pi.on("thinking_level_select", (_event, ctx) => {
    currentContext = ctx;
    syncSidebar(ctx);
    requestRender();
  });
  pi.on("message_start", (event, ctx) => {
    currentContext = ctx;
    if (event.message.role === "assistant") {
      thinkingFold.stop();
      if (ctx.mode === "tui" && (owns("editor") || owns("sidebar"))) {
        tokenRate.startMessage();
        syncSidebar(ctx); // Pi has persisted the input that started this request.
      }
    }
  });
  pi.on("message_update", (event, ctx) => {
    currentContext = ctx;
    if (event.message.role !== "assistant") return;
    if (ctx.mode === "tui" && (owns("editor") || owns("sidebar"))) tokenRate.observePartial(estimateAssistantTokens(event.message));
    const chatPainter = ctx.mode === "tui" && (owns("transcript") || claudeTools);
    if ((editorActive() && typeof ctx.ui.setWorkingMessage === "function") || chatPainter) {
      thinkingFold.observe(event.assistantMessageEvent, event.message);
    } else {
      thinkingFold.stop();
    }
  });
  pi.on("message_end", (event, ctx) => {
    currentContext = ctx;
    if (event.message.role === "assistant") {
      thinkingFold.stop();
      if (ctx.mode === "tui" && (owns("editor") || owns("sidebar"))) tokenRate.endMessage();
    } else if (owns("sidebar") && ctx.mode === "tui" && event.message.role === "toolResult") {
      skills.observeNested(event.message.nestedCalls?.calls ?? [], ctx.cwd);
    }
    refreshResources(ctx);
    syncVisibleMessages();
  });
  pi.on("session_info_changed", (_event, ctx) => { currentContext = ctx; syncSidebar(ctx); });
  if (owns("sidebar")) {
    pi.on("before_agent_start", (event, ctx) => {
      if (ctx.mode !== "tui") return;
      if (event.systemPromptOptions?.skills) skills.discover(event.systemPromptOptions.skills);
      if (event.messageType === "user") skills.observePrompt(event.prompt);
      refreshResources(ctx); syncSidebar(ctx);
    });
    pi.on("tool_execution_start", (event, ctx) => {
      if (ctx.mode !== "tui") return;
      sidebar.mcpCallStarted(event.toolCallId, event.toolName, () => pi.getAllTools());
      skills.readStart(event.toolCallId, event.toolName, event.args, ctx.cwd);
      syncSidebar(ctx); // message_end precedes persistence; the tool starts after it.
    });
    pi.on("tool_execution_end", (event, ctx) => {
      if (ctx.mode !== "tui") return;
      sidebar.mcpCallEnded(event, ctx.signal?.aborted === true);
      skills.readEnd(event.toolCallId, event.isError);
      refreshResources(ctx);
    });
  }
  pi.on("turn_end", (_event, ctx) => {
    currentContext = ctx;
    syncSidebar(ctx);
  });
  pi.on("agent_settled", (_event, ctx) => {
    currentContext = ctx;
    refreshResources(ctx);
    syncSidebar(ctx);
  });
  pi.on("session_compact", (_event, ctx) => {
    currentContext = ctx;
    contextUsage.reset();
    syncSidebar(ctx);
  });
  pi.on("session_tree", (_event, ctx) => {
    currentContext = ctx;
    contextUsage.reset();
    thinkingFold.stop();
    if (owns("sidebar") && ctx.mode === "tui") {
      branchFacts = undefined; skills.restore(ctx.sessionManager.getBranch(), ctx.cwd);
      refreshResources(ctx);
    }
    syncSidebar(ctx);
    syncVisibleMessages();
  });
  pi.on("session_shutdown", (_event, ctx) => {
    invalidateSession();
    workingWord = undefined;
    try {
      setWaveActive(false);
      thinkingFold.stop();
      thinkingDurations.clear();
      tokenRate.dispose();
      selection.dispose();
      images?.dispose();
      stopDashboard();
      mcpFiles.clear();
      branch.dispose();
      chatSurface?.dispose();
      chatSurface = undefined;
      groupPainter = undefined;
      conversations?.dispose();
      conversations = undefined;
      activeTui = undefined;
      sidebar.dispose();
    } finally { hiddenThinkingLabel.sync(undefined); }
    requestRender(true);
    currentContext = undefined;
    if (ctx.mode !== "tui") return;
    // Host chrome has no header/footer ownership getters. /reload resets it;
    // cleanup must not clear a successor's slots (or any unselected surface).
    activeEditor = undefined;
    contextUsage.reset();
    gitBranch = null;
    requestRender = () => {};
  });

  const apply = (patch: Partial<SlateConfig>, message: string, ctx: ExtensionContext, preview = false): boolean => {
    try {
      if (preview) config = { ...config, ...patch };
      else {
        const warning = saveConfig(patch);
        if (warning) { ctx.ui.notify(warning, "warning"); return false; }
      }
      setProgressStyle(config.progress ?? "waves");
      if (owns("sidebar")) {
        sidebar.setStyle(config.sidebarStyle);
        sidebar.setTokenDetails(config.sidebarTokenDetails);
        sidebar.setSessionLabel(config.sessionLabel);
        sidebar.setPreferredWidth(config.sidebarPercent);
        sidebar.setHidden(config.focused === true);
        sidebar.setFolds(config.sidebarSections);
      }
      activeEditor?.setPaddingX(composerPaddingX(config.density));
      syncVisibleMessages();
      requestRender(true);
      if (!preview) ctx.ui.notify(message, "info");
      return true;
    } catch (error) {
      const messageText = error instanceof Error ? error.message : String(error);
      ctx.ui.notify(`Could not save Slate settings: ${messageText}`, "error");
      return false;
    }
  };

  const applyNamedTheme = (ctx: ExtensionContext, name: string): boolean => {
    const result = ctx.ui.setTheme(name);
    if (!result.success) {
      ctx.ui.notify(result.error ?? `Could not load ${name}. Run /reload first.`, "error");
      return false;
    }
    persistTheme(ctx.cwd, name);
    if (slateTheme(name) && !ensureUserTheme(name)) {
      ctx.ui.notify(`Could not write a fallback copy for ${name}; removing pi-slate may make it unloadable.`, "warning");
    }
    requestRender(true);
    ctx.ui.notify(`Theme set to ${name === SLATE_NATIVE_THEME ? "system default" : name}`, "info");
    return true;
  };

  /** Open a file or URL with the platform opener; false on a non-zero exit or a failed launch. */
  const openExternal = async (target: string): Promise<boolean> => {
    const { command, args } = openExternalArgs(target);
    try { return (await pi.exec(command, args, { timeout: 5000 })).code === 0; } catch { return false; }
  };

  /** Open the issue tracker; only a failure needs feedback, and only to the session that asked. */
  const openIssues = async (ctx: ExtensionContext): Promise<void> => {
    const owner = sessionEpoch;
    const opened = await openExternal(SLATE_ISSUES_URL);
    if (opened || owner !== sessionEpoch) return;
    try { void ctx.mode; } catch { return; } // An invalidated context belongs to a finished session.
    ctx.ui.notify(`Open ${SLATE_ISSUES_URL}`, "error");
  };

  const applyFocused = (ctx: ExtensionContext, on = !config.focused, preview = false) =>
    apply({ focused: on }, on ? "Focused mode on" : "Focused mode off", ctx, preview);
  const applyPid = (ctx: ExtensionContext, on = !config.showPid, preview = false) =>
    apply({ showPid: on }, on ? "PID display on" : "PID display off", ctx, preview);
  const applyEffortBorder = (ctx: ExtensionContext, on = !config.effortBorderColor, preview = false) =>
    apply({ effortBorderColor: on }, on ? "Effort border color on" : "Effort border color off", ctx, preview);
  const applyDensity = (ctx: ExtensionContext, density: SlateConfig["density"] = config.density === "compact" ? "comfortable" : "compact", preview = false) =>
    apply({ density }, `Message Spacing set to ${density}`, ctx, preview);
  const applyFooter = (ctx: ExtensionContext, footer: SlateConfig["composerMetadata"] = config.composerMetadata === "minimal" ? "standard" : "minimal", preview = false) =>
    apply({ composerMetadata: footer }, `Composer metadata set to ${footer}`, ctx, preview);

  const styleSettings = (ctx: ExtensionContext) => ({
    effortBorder: valueSetting("Effort border", "Colors the composer border by effort.", ON_OFF,
      () => config.effortBorderColor === true, (on, preview) => applyEffortBorder(ctx, on, preview)),
    logo: valueSetting("Logo", "The mark in the header.", [["original", "Original"], ["minimal", "Minimal"]] as const,
      () => config.logo ?? "minimal", (logo, preview) => apply({ logo }, `Header logo set to ${logo}`, ctx, preview)),
    progress: valueSetting("Working animation", "Shown while Pi is working.", PROGRESS_STYLES.map(style => [style, PROGRESS_LABELS[style]] as const),
      () => config.progress ?? "waves", (progress, preview) => preview || apply({ progress }, `Progress indicator set to ${PROGRESS_LABELS[progress]}`, ctx)),
  });
  const pickTheme = (ctx: ExtensionContext) => selectSlateTheme(ctx, name => applyNamedTheme(ctx, name), styleSettings(ctx));

  const shortcutHandlers = {
    sidebar: applyFocused, theme: pickTheme, pid: applyPid, "effort-border": applyEffortBorder, density: applyDensity, footer: applyFooter,
  };
  for (const { id, label } of SHORTCUT_ACTIONS) {
    if (id === "prompts" || id === "skills" || isComposerAction(id)) continue;
    const key = configuredShortcut(id);
    if (key) pi.registerShortcut(key, { description: label, handler: async ctx => { await shortcutHandlers[id as keyof typeof shortcutHandlers](ctx); } });
  }

  const withSettingsReload = async (ctx: ExtensionCommandContext,
    open: (save: Parameters<typeof openShortcutsPanel>[3], signal: AbortSignal) => Promise<boolean>): Promise<void> => {
    const owner = sessionEpoch;
    const panel = new AbortController();
    openShortcutPanels.add(panel);
    let reload: boolean;
    try {
      reload = await open((previous, next, recorded) => {
        if (owner !== sessionEpoch) return "The session changed. Reopen /shortcuts.";
        try {
          return saveConfig(raw => {
            const merged = mergeShortcuts(raw.shortcuts, previous, next, recorded);
            return "error" in merged ? merged.error : { shortcuts: merged.raw };
          });
        } catch (error) {
          return `Could not save Slate settings: ${error instanceof Error ? error.message : String(error)}`;
        }
      }, panel.signal);
    } finally {
      openShortcutPanels.delete(panel);
      if (!openShortcutPanels.size) wakeShortcutReload();
    }
    if (!reload || owner !== sessionEpoch) return;
    if (pendingShortcutReload) return pendingShortcutReload;
    const pending = pendingShortcutReload = (async () => {
      await ctx.waitForIdle();
      while (owner === sessionEpoch && openShortcutPanels.size) {
        await new Promise<void>(resolve => { panelsClosed = resolve; });
      }
      if (owner === sessionEpoch) await ctx.reload();
    })();
    try { await pending; }
    finally { if (pendingShortcutReload === pending) pendingShortcutReload = undefined; }
  };
  pi.registerCommand("shortcuts", {
    description: "Assign keyboard shortcuts to Slate actions",
    handler: async (_args, ctx) => withSettingsReload(ctx, (save, signal) =>
      openShortcutsPanel(ctx, loadConfig(configPath).config.shortcuts, { ownsEditor: owns("editor") }, save, signal)),
  });

  // Pi 1.4 has no built-in /theme command; core theme selection lives in /settings.
  pi.registerCommand("theme", {
    description: "Choose a theme with live preview",
    handler: async (args, ctx) => {
      if (args.trim() && args.trim() !== "slate") { ctx.ui.notify("Usage: /theme (Pi themes are also available in /settings)", "info"); return; }
      await pickTheme(ctx);
    },
  });

  const report = diagnostics.report.bind(diagnostics, SLATE_VERSION, VERSION, selected);

  const settingsRows = (ctx: ExtensionContext): SettingsRow[] => {
    const layout = (setting: ReturnType<typeof valueSetting>, aliases: string, preview?: SettingsRow["preview"]): SettingsRow =>
      ({ ...setting, section: "Layout", aliases, setting, preview });
    const sidebarShown = () => !config.focused;
    const pidShown = () => config.showPid === true;
    // Every sketch starts from the saved layout; the row's own part overrides it.
    const saved = () => ({ sidebarPercent: config.sidebarPercent ?? SIDEBAR_PERCENT_DEFAULT, sidebar: sidebarShown(),
      comfortable: config.density === "comfortable", details: config.composerMetadata !== "minimal", pid: pidShown() });
    return [
      layout(valueSetting("Composer details", "Minimal hides the model and thinking level.",
        [["standard", "Standard"], ["minimal", "Minimal"]] as const, () => config.composerMetadata,
        (footer, preview) => applyFooter(ctx, footer, preview)), "footer", () => ({ ...saved(), part: "details", on: config.composerMetadata === "standard" })),
      layout(valueSetting<SlateConfig["messageLength"]>("Message history", "Visible messages when the transcript surface is enabled.",
        [[undefined, "Default"], ["all", "All"]], () => config.messageLength,
        (messageLength, preview) => apply({ messageLength }, messageLengthMessage(messageLength), ctx, preview), {
          parse: input => { const parsed = parseMessageLengthArg(input); return parsed.ok ? { value: parsed.value } : undefined; },
          format: String, initial: String(MESSAGE_LENGTH_DEFAULT), error: "Enter a message count from 1 to 2000.",
        }), "message-length"),
      layout(valueSetting("Message Spacing", "Room between messages and around the composer.",
        [["comfortable", "Comfortable"], ["compact", "Compact"]] as const, () => config.density,
        (density, preview) => applyDensity(ctx, density, preview)), "density", () => ({ ...saved(), part: "spacing", on: config.density === "comfortable" })),
      layout(valueSetting("Process ID", "Shows or hides the process ID.", ON_OFF,
        pidShown, (on, preview) => applyPid(ctx, on, preview)), "pid", () => ({ ...saved(), part: "pid", on: pidShown() })),
      layout(valueSetting("Session Name", "Show the session ID or the name set with /name.",
        [["id", "Session ID"], ["name", "Session name"], ["off", "Off"]] as const, () => config.sessionLabel ?? "id",
        (sessionLabel, preview) => apply({ sessionLabel }, `Session label set to ${sessionLabel}`, ctx, preview)),
        "title", () => ({ ...saved(), part: "identity", on: config.sessionLabel !== "off", sessionLabel: config.sessionLabel })),
      layout(valueSetting("Sidebar", "Shows or hides the sidebar.", [[true, "Shown"], [false, "Hidden"]] as const,
        sidebarShown, (shown, preview) => applyFocused(ctx, !shown, preview)), "focused", () => ({ ...saved(), part: "sidebar", on: sidebarShown() })),
      layout(valueSetting("Sidebar styling", "Default stacks speed and cache.",
        [["default", "Default"], ["compact", "Compact"]] as const, () => config.sidebarStyle ?? "default",
        (sidebarStyle, preview) => apply({ sidebarStyle }, `Sidebar styling set to ${sidebarStyle}`, ctx, preview)),
        "style", () => ({ ...saved(), part: "perf", on: true, sidebarStyle: config.sidebarStyle })),
      layout(valueSetting("Sidebar token details", "Show output tokens and cache writes in the Default sidebar when they fit.",
        [[false, "Hidden"], [true, "Shown"]] as const, () => config.sidebarTokenDetails,
        (sidebarTokenDetails, preview) => apply({ sidebarTokenDetails }, `Sidebar token details ${sidebarTokenDetails ? "shown" : "hidden"}`, ctx, preview)),
        "out output write cache speed"),
      layout(valueSetting<number | undefined>("Sidebar width", "Default uses 20%, up to 40 columns.",
        [[undefined, "Default"], [SIDEBAR_PERCENT_NARROW, "Narrow"], [SIDEBAR_PERCENT_MEDIUM, "Medium"], [SIDEBAR_PERCENT_WIDE, "Wide"]],
        () => config.sidebarPercent, (sidebarPercent, preview) => apply({ sidebarPercent }, widthMessage(sidebarPercent), ctx, preview), {
          parse: input => { const parsed = parseSidebarWidthArg(input); return parsed.ok ? { value: parsed.percent } : undefined; },
          format: String, unit: "%", initial: "30", error: "Enter a width from 0 to 80%.",
        }), "width", () => ({ ...saved(), part: "sidebar", on: true })),
      ...[...SURFACES.map((surface): SettingsRow => {
        const label = { header: "Header", footer: "Footer", editor: "Editor", sidebar: "Sidebar", "tool-cards": "Tool cards", transcript: "Transcript" }[surface];
        const detail = {
          header: "Slate draws the header: logo, model and session.",
          footer: "Slate draws the footer instead of Pi.",
          editor: "Slate draws the composer and its details.",
          sidebar: "Slate draws the sidebar when it is shown.",
          "tool-cards": "Slate styles tool calls and their results.",
          transcript: "Slate draws and limits the visible message history.",
        }[surface];
        const setting = valueSetting(label, detail, ON_OFF, () => has(config.surfaces, surface),
          (on, preview) => preview || apply({ surfaces: SURFACES.filter(name => name === surface ? on : has(config.surfaces, name)) },
            `${label} surface ${on ? "on" : "off"} (reload required)`, ctx));
        return { section: SURFACES_SECTION, label, detail, aliases: `surfaces ${surface}`, setting,
          preview: edit => ({ ...saved(), part: surface, on: setting.selection(edit?.index) }) };
      }), toolCardModeRow(ctx, saved)].sort((a, b) => a.label.localeCompare(b.label)),
    ];
  };

  const toolCardModeRow = (ctx: ExtensionContext, saved: () => Omit<ReturnType<NonNullable<SettingsRow["preview"]>>, "part" | "on">): SettingsRow => {
    const label = "Tool card mode";
    const detail = "Compatible keeps other extensions' read, edit and write tools. No Slate diffs for write.";
    const setting = valueSetting<SlateConfig["toolCardMode"]>(label, detail, [[undefined, "Slate tools"], ["compatible", "Compatible"]],
      () => config.toolCardMode,
      (toolCardMode, preview) => preview || apply({ toolCardMode }, `${label} set to ${toolCardMode ?? "Slate tools"} (reload required)`, ctx));
    return { section: SURFACES_SECTION, label, detail, aliases: "toolCardMode compatible better-edit", setting,
      preview: () => ({ ...saved(), part: "tool-cards", on: true }) };
  };

  pi.registerCommand("slate", {
    description: "Open Slate settings",
    getArgumentCompletions: prefix => "settings".startsWith(prefix.trimStart().toLowerCase()) ? [{ value: "settings", label: "settings" }] : null,
    handler: async (args, ctx) => {
      const mode = args.trim().toLowerCase();
      if (mode && mode !== "settings") { ctx.ui.notify(SLATE_USAGE, "error"); return; }
      if (ctx.mode !== "tui") { ctx.ui.notify(report(), "info"); return; }
      await withSettingsReload(ctx, async (save, signal) => {
        const reloadKey = () => `${config.surfaces.join(" ")} ${config.toolCardMode ?? ""}`;
        const before = reloadKey();
        const styles = styleSettings(ctx);
        let panel: SettingsPanel | undefined;
        let savedShortcuts = false;
        const abort = () => panel?.dispose();
        signal.addEventListener("abort", abort, { once: true });
        try {
          await ctx.ui.custom<void>((tui, _theme, keys, done) => {
            panel = new SettingsPanel(settingsRows(ctx), tui, () => ctx.ui.theme, keys, {
              styles, diagnostics: report, reportBug: () => { void openIssues(ctx); }, close: () => done(),
              theme: back => {
                const interaction = themeInteraction(ctx, name => applyNamedTheme(ctx, name), styles);
                if (!interaction) return undefined;
                return { component: interaction.create(tui, keys, name => { interaction.finish(name); back(); }, true),
                  dispose: interaction.restore };
              },
              bindings: back => new ShortcutsPanel(loadConfig(configPath).config.shortcuts, tui, () => ctx.ui.theme, keys,
                { ownsEditor: owns("editor"), embedded: true }, save, saved => { savedShortcuts ||= saved; back(); }),
            });
            if (signal.aborted) panel.dispose();
            return panel;
          }, PICKER_OVERLAY);
        } finally {
          panel?.dispose();
          signal.removeEventListener("abort", abort);
        }
        if (signal.aborted) return false;
        return savedShortcuts || (before !== reloadKey() && await ctx.ui.confirm("Reload Slate?",
          "Surface changes apply after /reload. Reload now?"));
      });
    },
  });
}
