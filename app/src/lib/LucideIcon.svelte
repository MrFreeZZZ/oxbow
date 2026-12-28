<script lang="ts" module>
  // Lucide 1.94.0 (GitHub and GitLab from 0.468.0), see THIRD-PARTY-NOTICES.txt.
  import { lucideArrowUp } from "./icons";
  import type { Snippet } from "svelte";
  import type { Section } from "./settingsRows";

  export type LucideName = Section["id"] | "bug" | "github" | "gitlab" | "slash" | "chevrons-left-right"
    | "star" | "history" | "file-diff" | "archive" | "git-pull-request" | "message-square-text" | "scroll-text" | "file-clock"
    | "layers" | "folder" | "house" | "globe" | "tag" | "git-commit-horizontal" | "git-branch" | "box" | "hard-drive"
    | "triangle-alert" | "plus" | "ellipsis" | "download" | "lock" | "chevron-down" | "chevron-right" | "chevron-up"
    | "panel-left" | "panel-right" | "chevron-left" | "git-branch-plus" | "code-xml" | "search" | "x" | "refresh-cw"
    | "check" | "circle" | "loader-circle" | "circle-help" | "info" | "cloud" | "chevrons-down-up" | "chevrons-up-down"
    | "arrow-down" | "arrow-up" | "upload" | "external-link" | "undo-2" | "life-buoy"
    | "square-check" | "square-minus" | "list-plus" | "list-checks" | "trash-2" | "copy"
    | "align-left" | "pilcrow" | "space" | "wrap-text" | "text" | "columns-2" | "columns-3" | "rows-2"
    | "fold-vertical" | "unfold-vertical" | "image" | "corner-down-left" | "arrow-right-to-line" | "pencil"
    | "file" | "user" | "arrow-right" | "circle-check"
    | "square-terminal" | "terminal" | "settings" | "shield-alert"
    | "git-merge" | "git-graph" | "split" | "file-down" | "cherry" | "rotate-ccw"
    | "git-compare-arrows" | "archive-restore" | "eye-off" | "folder-open" | "database" | "search-code"
    | "key-round" | "cloud-off" | "webhook" | "folder-git-2" | "lock-open" | "log-out"
    | "log-in" | "pause" | "play" | "calendar-days" | "list-ordered" | "lightbulb" | "target"
    | "list-x" | "activity" | "clock" | "rotate-cw" | "circle-stop"
    | "arrow-left-right" | "corner-up-right" | "file-text" | "circle-dashed" | "circle-alert"
    | "circle-x" | "minimize-2" | "maximize-2" | "sliders-horizontal" | "calendar"
    | "arrow-up-right" | "arrow-up-from-line" | "move-right"
    | "keyboard" | "folder-plus" | "folder-search" | "link" | "image-off" | "image-plus"
    | "file-json" | "list" | "circle-ellipsis"
    | "grip-vertical" | "message-square-plus" | "message-square" | "minus" | "equal"
    | "file-plus" | "file-pen" | "file-minus" | "text-cursor-input" | "file-question" | "file-warning"
    | "square-play" | "binary" | "arrow-left" | "git-commit-vertical" | "dot";

  const icons = iconTable();
  function iconTable(): Record<LucideName, Snippet<[LucideName, boolean]>> {
    return {
      "general": iconGeneral,
      "settings": iconGeneral,
      "updates": iconRefreshCw,
      "theme": iconTheme,
      "fonts": iconText,
      "filters": iconSlidersHorizontal,
      "diff": iconDiff,
      "keys": iconKeys,
      "keyboard": iconKeys,
      "accounts": iconAccounts,
      "git": iconGit,
      "git-branch": iconGit,
      "branches": iconBranches,
      "safety": iconSafety,
      "integrations": iconIntegrations,
      "commands": iconCommands,
      "square-terminal": iconCommands,
      "repo": iconRepo,
      "folder": iconRepo,
      "house": iconHouse,
      "repoFiles": iconRepofiles,
      "bug": iconBug,
      "github": iconGitHub,
      "gitlab": iconGitLab,
      "slash": iconSlash,
      "chevrons-left-right": iconChevronsLeftRight,
      "history": iconHistory,
      "file-diff": iconFileDiff,
      "archive": iconArchive,
      "git-pull-request": iconGitPullRequest,
      "message-square-text": iconMessageSquareText,
      "scroll-text": iconScrollText,
      "file-clock": iconFileClock,
      "layers": iconLayers,
      "globe": iconGlobe,
      "star": iconStar,
      "tag": iconTag,
      "git-commit-horizontal": iconGitCommitHorizontal,
      "box": iconBox,
      "hard-drive": iconHardDrive,
      "triangle-alert": iconTriangleAlert,
      "check": iconCheck,
      "circle": iconCircle,
      "loader-circle": iconLoaderCircle,
      "circle-help": iconCircleHelp,
      "info": iconInfo,
      "cloud": iconCloud,
      "plus": iconPlus,
      "ellipsis": iconEllipsis,
      "download": iconDownload,
      "lock": iconLock,
      "chevron-down": iconChevronDown,
      "chevron-right": iconChevronRight,
      "chevron-up": iconChevronUp,
      "chevrons-down-up": iconChevronsDownUp,
      "chevrons-up-down": iconChevronsUpDown,
      "panel-left": iconPanelLeft,
      "panel-right": iconPanelLeft,
      "chevron-left": iconChevronLeft,
      "git-branch-plus": iconGitBranchPlus,
      "code-xml": iconCodeXml,
      "search": iconSearch,
      "x": iconX,
      "refresh-cw": iconRefreshCw,
      "arrow-down": iconArrowDown,
      "arrow-up": iconArrowUp,
      "upload": iconUpload,
      "external-link": iconExternalLink,
      "undo-2": iconUndo2,
      "life-buoy": iconLifeBuoy,
      "terminal": iconTerminal,
      "square-check": iconSquareCheck,
      "square-minus": iconSquareMinus,
      "list-plus": iconListPlus,
      "list-checks": iconListChecks,
      "trash-2": iconTrash2,
      "copy": iconCopy,
      "align-left": iconAlignLeft,
      "pilcrow": iconPilcrow,
      "space": iconSpace,
      "wrap-text": iconWrapText,
      "text": iconText,
      "columns-2": iconColumns2,
      "columns-3": iconColumns2,
      "rows-2": iconColumns2,
      "fold-vertical": iconFoldVertical,
      "unfold-vertical": iconFoldVertical,
      "image": iconImage,
      "corner-down-left": iconCornerDownLeft,
      "arrow-right-to-line": iconArrowRightToLine,
      "pencil": iconPencil,
      "file": iconFile,
      "user": iconUser,
      "arrow-right": iconArrowRight,
      "circle-check": iconCircleCheck,
      "git-merge": iconGitMerge,
      "git-graph": iconGitGraph,
      "split": iconSplit,
      "file-down": iconFileDown,
      "cherry": iconCherry,
      "rotate-ccw": iconRotateCcw,
      "git-compare-arrows": iconGitCompareArrows,
      "archive-restore": iconArchiveRestore,
      "eye-off": iconEyeOff,
      "folder-open": iconFolderOpen,
      "database": iconDatabase,
      "search-code": iconSearchCode,
      "key-round": iconKeyRound,
      "cloud-off": iconCloudOff,
      "webhook": iconWebhook,
      "folder-git-2": iconFolderGit2,
      "lock-open": iconLockOpen,
      "log-out": iconLogOut,
      "log-in": iconLogIn,
      "pause": iconPause,
      "play": iconPlay,
      "calendar-days": iconCalendarDays,
      "list-ordered": iconListOrdered,
      "lightbulb": iconLightbulb,
      "target": iconTarget,
      "list-x": iconListX,
      "activity": iconActivity,
      "clock": iconClock,
      "rotate-cw": iconRotateCw,
      "circle-stop": iconCircleStop,
      "arrow-left-right": iconArrowLeftRight,
      "corner-up-right": iconCornerUpRight,
      "file-text": iconFileText,
      "circle-dashed": iconCircleDashed,
      "circle-alert": iconCircleAlert,
      "circle-x": iconCircleX,
      "minimize-2": iconMinimize2,
      "maximize-2": iconMaximize2,
      "sliders-horizontal": iconSlidersHorizontal,
      "calendar": iconCalendar,
      "arrow-up-right": iconArrowUpRight,
      "arrow-up-from-line": iconArrowUpFromLine,
      "move-right": iconMoveRight,
      "shield-alert": iconShieldAlert,
      "folder-plus": iconFolderPlus,
      "folder-search": iconFolderSearch,
      "link": iconLink,
      "image-off": iconImageOff,
      "image-plus": iconImagePlus,
      "file-json": iconFileJson,
      "list": iconList,
      "circle-ellipsis": iconCircleEllipsis,
      "grip-vertical": iconGripVertical,
      "message-square-plus": iconMessageSquarePlus,
      "message-square": iconMessageSquare,
      "minus": iconMinus,
      "equal": iconEqual,
      "square-play": iconSquarePlay,
      "binary": iconBinary,
      "file-plus": iconFilePlus,
      "file-pen": iconFilePen,
      "file-minus": iconFileMinus,
      "text-cursor-input": iconTextCursorInput,
      "file-question": iconFileQuestion,
      "file-warning": iconFileWarning,
      "arrow-left": iconArrowLeft,
      "git-commit-vertical": iconGitCommitVertical,
      "dot": iconDot,
    };
  }
</script>

<script lang="ts">
  let { name, size = 18, color, label, paneFilled = false, symbolId }: {
    name: LucideName;
    size?: number;
    color?: string;
    label?: string;
    paneFilled?: boolean;
    symbolId?: string;
  } = $props();
</script>

{#if symbolId}
  <svg width="0" height="0" aria-hidden="true" style:position="absolute">
    <symbol id={symbolId} viewBox="0 0 24 24">{@render icons[name](name, paneFilled)}</symbol>
  </svg>
{:else}
<svg
  width={size} height={size} viewBox="0 0 24 24" fill="none" style:color={color}
  stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"
  role={label ? "img" : undefined} aria-label={label} data-tooltip={label} aria-hidden={label ? undefined : "true"}
>
  {@render icons[name](name, paneFilled)}
</svg>
{/if}

{#snippet iconGeneral()}
  <path d="M9.671 4.136a2.34 2.34 0 0 1 4.659 0 2.34 2.34 0 0 0 3.319 1.915 2.34 2.34 0 0 1 2.33 4.033 2.34 2.34 0 0 0 0 3.831 2.34 2.34 0 0 1-2.33 4.033 2.34 2.34 0 0 0-3.319 1.915 2.34 2.34 0 0 1-4.659 0 2.34 2.34 0 0 0-3.32-1.915 2.34 2.34 0 0 1-2.33-4.033 2.34 2.34 0 0 0 0-3.831A2.34 2.34 0 0 1 6.35 6.051a2.34 2.34 0 0 0 3.319-1.915" />
  <circle cx="12" cy="12" r="3" />
{/snippet}

{#snippet iconTheme()}
  <circle cx="12" cy="12" r="4" />
  <path d="M12 2v2" />
  <path d="M12 20v2" />
  <path d="m4.93 4.93 1.41 1.41" />
  <path d="m17.66 17.66 1.41 1.41" />
  <path d="M2 12h2" />
  <path d="M20 12h2" />
  <path d="m6.34 17.66-1.41 1.41" />
  <path d="m19.07 4.93-1.41 1.41" />
{/snippet}

{#snippet iconDiff()}
  <path d="M12 3v14" />
  <path d="M5 10h14" />
  <path d="M5 21h14" />
{/snippet}

{#snippet iconKeys()}
  <path d="M10 8h.01" />
  <path d="M12 12h.01" />
  <path d="M14 8h.01" />
  <path d="M16 12h.01" />
  <path d="M18 8h.01" />
  <path d="M6 8h.01" />
  <path d="M7 16h10" />
  <path d="M8 12h.01" />
  <rect width="20" height="16" x="2" y="4" rx="2" />
{/snippet}

{#snippet iconAccounts()}
  <path d="M17.925 20.056a6 6 0 0 0-11.851.001" />
  <circle cx="12" cy="11" r="4" />
  <circle cx="12" cy="12" r="10" />
{/snippet}

{#snippet iconGit()}
  <path d="M15 6a9 9 0 0 0-9 9V3" />
  <circle cx="18" cy="6" r="3" />
  <circle cx="6" cy="18" r="3" />
{/snippet}

{#snippet iconBranches()}
  <circle cx="12" cy="18" r="3" />
  <circle cx="6" cy="6" r="3" />
  <circle cx="18" cy="6" r="3" />
  <path d="M18 9v2c0 .6-.4 1-1 1H7c-.6 0-1-.4-1-1V9" />
  <path d="M12 12v3" />
{/snippet}

{#snippet iconSafety()}
  <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" />
{/snippet}

{#snippet iconIntegrations()}
  <path d="M12 22v-5" />
  <path d="M15 8V2" />
  <path d="M17 8a1 1 0 0 1 1 1v4a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V9a1 1 0 0 1 1-1z" />
  <path d="M9 8V2" />
{/snippet}

{#snippet iconCommands()}
  <path d="m7 11 2-2-2-2" />
  <path d="M11 13h4" />
  <rect width="18" height="18" x="3" y="3" rx="2" ry="2" />
{/snippet}

{#snippet iconRepo()}
  <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
{/snippet}

{#snippet iconHouse()}
  <path d="M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8" />
  <path d="M3 10a2 2 0 0 1 .709-1.528l7-6a2 2 0 0 1 2.582 0l7 6A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
{/snippet}

{#snippet iconRepofiles()}
  <path d="M15 2h-4a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V8" />
  <path d="M16.706 2.706A2.4 2.4 0 0 0 15 2v5a1 1 0 0 0 1 1h5a2.4 2.4 0 0 0-.706-1.706z" />
  <path d="M5 7a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h8a2 2 0 0 0 1.732-1" />
{/snippet}

{#snippet iconGitHub()}
  <path d="M15 22v-4a4.8 4.8 0 0 0-1-3.5c3 0 6-2 6-5.5.08-1.25-.27-2.48-1-3.5.28-1.15.28-2.35 0-3.5 0 0-1 0-3 1.5-2.64-.5-5.36-.5-8 0C6 2 5 2 5 2c-.3 1.15-.3 2.35 0 3.5A5.403 5.403 0 0 0 4 9c0 3.5 3 5.5 6 5.5-.39.49-.68 1.05-.85 1.65-.17.6-.22 1.23-.15 1.85v4" />
  <path d="M9 18c-4.51 2-5-2-7-2" />
{/snippet}

{#snippet iconGitLab()}
  <path d="m22 13.29-3.33-10a.42.42 0 0 0-.14-.18.38.38 0 0 0-.22-.11.39.39 0 0 0-.23.07.42.42 0 0 0-.14.18l-2.26 6.67H8.32L6.1 3.26a.42.42 0 0 0-.1-.18.38.38 0 0 0-.26-.08.39.39 0 0 0-.23.07.42.42 0 0 0-.14.18L2 13.29a.74.74 0 0 0 .27.83L12 21l9.69-6.88a.71.71 0 0 0 .31-.83Z" />
{/snippet}

{#snippet iconSlash()}
  <path d="M22 2 2 22" />
{/snippet}

{#snippet iconChevronsLeftRight()}
  <path d="m9 7-5 5 5 5" />
  <path d="m15 7 5 5-5 5" />
{/snippet}

{#snippet iconBug()}
  <path d="M12 20v-9" />
  <path d="M14 7a4 4 0 0 1 4 4v3a6 6 0 0 1-12 0v-3a4 4 0 0 1 4-4z" />
  <path d="M14.12 3.88 16 2" />
  <path d="M21 21a4 4 0 0 0-3.81-4" />
  <path d="M21 5a4 4 0 0 1-3.55 3.97" />
  <path d="M22 13h-4" />
  <path d="M3 21a4 4 0 0 1 3.81-4" />
  <path d="M3 5a4 4 0 0 0 3.55 3.97" />
  <path d="M6 13H2" />
  <path d="m8 2 1.88 1.88" />
  <path d="M9 7.13V6a3 3 0 1 1 6 0v1.13" />
{/snippet}

{#snippet iconHistory()}
  <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
  <path d="M3 3v5h5" />
  <path d="M12 7v5l4 2" />
{/snippet}

{#snippet iconFileDiff()}
  <path d="M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z" />
  <path d="M9 10h6" />
  <path d="M12 13V7" />
  <path d="M9 17h6" />
{/snippet}

{#snippet iconArchive()}
  <rect width="20" height="5" x="2" y="3" rx="1" />
  <path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8" />
  <path d="M10 12h4" />
{/snippet}

{#snippet iconGitPullRequest()}
  <circle cx="18" cy="18" r="3" />
  <circle cx="6" cy="6" r="3" />
  <path d="M13 6h3a2 2 0 0 1 2 2v7" />
  <line x1="6" x2="6" y1="9" y2="21" />
{/snippet}

{#snippet iconMessageSquareText()}
  <path d="M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z" />
  <path d="M7 11h10" />
  <path d="M7 15h6" />
  <path d="M7 7h8" />
{/snippet}

{#snippet iconScrollText()}
  <path d="M15 12h-5" />
  <path d="M15 8h-5" />
  <path d="M19 17V5a2 2 0 0 0-2-2H4" />
  <path d="M8 21h12a2 2 0 0 0 2-2v-1a1 1 0 0 0-1-1H11a1 1 0 0 0-1 1v1a2 2 0 1 1-4 0V5a2 2 0 1 0-4 0v2a1 1 0 0 0 1 1h3" />
{/snippet}

{#snippet iconFileClock()}
  <path d="M14 2v5a1 1 0 0 0 1 1h5" />
  <path d="M14.5 22H18a2 2 0 0 0 2-2V8a2.4 2.4 0 0 0-.706-1.706l-3.588-3.588A2.4 2.4 0 0 0 14 2H6a2 2 0 0 0-2 2v4.512" />
  <path d="M7 15.5v1.7l1 .625" />
  <circle cx="7" cy="17" r="5" />
{/snippet}

{#snippet iconLayers()}
  <path d="M12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83z" />
  <path d="M2 12a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 12" />
  <path d="M2 17a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 17" />
{/snippet}

{#snippet iconGlobe()}
  <circle cx="12" cy="12" r="10" />
  <path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20" />
  <path d="M2 12h20" />
{/snippet}

{#snippet iconStar()}
  <path d="M11.525 2.295a.53.53 0 0 1 .95 0l2.31 4.679a2.12 2.12 0 0 0 1.595 1.16l5.164.756a.53.53 0 0 1 .294.904l-3.736 3.638a2.12 2.12 0 0 0-.61 1.878l.88 5.14a.53.53 0 0 1-.77.56l-4.618-2.428a2.12 2.12 0 0 0-1.973 0L6.396 21.01a.53.53 0 0 1-.77-.56l.88-5.139a2.12 2.12 0 0 0-.61-1.879L2.16 9.795a.53.53 0 0 1 .294-.906l5.163-.755a2.12 2.12 0 0 0 1.597-1.16z"/>
{/snippet}

{#snippet iconTag()}
  <path d="M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8.704 8.704a2.426 2.426 0 0 0 3.42 0l6.58-6.58a2.426 2.426 0 0 0 0-3.42z" />
  <circle cx="7.5" cy="7.5" r=".5" fill="currentColor" />
{/snippet}

{#snippet iconGitCommitHorizontal()}
  <circle cx="12" cy="12" r="3" />
  <line x1="3" x2="9" y1="12" y2="12" />
  <line x1="15" x2="21" y1="12" y2="12" />
{/snippet}

{#snippet iconBox()}
  <path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z" />
  <path d="m3.3 7 8.7 5 8.7-5" />
  <path d="M12 22V12" />
{/snippet}

{#snippet iconHardDrive()}
  <path d="M10 16h.01" />
  <path d="M2.212 11.577a2 2 0 0 0-.212.896V18a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-5.527a2 2 0 0 0-.212-.896L18.55 5.11A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z" />
  <path d="M21.946 12.013H2.054" />
  <path d="M6 16h.01" />
{/snippet}

{#snippet iconTriangleAlert()}
  <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3" />
  <path d="M12 9v4" />
  <path d="M12 17h.01" />
{/snippet}

{#snippet iconCircle()}
  <circle cx="12" cy="12" r="10" pathLength="100" />
{/snippet}

{#snippet iconLoaderCircle()}
  <path d="M21 12a9 9 0 1 1-6.219-8.56" />
{/snippet}

{#snippet iconCheck()}
  <path d="M20 6 9 17l-5-5" />
{/snippet}

{#snippet iconCircleHelp()}
  <circle cx="12" cy="12" r="10" />
  <path d="M9 9.5a3 2.5 0 0 1 6 0c0 2-2 2-3 3.5" />
  <path d="M12 17h.01" />
{/snippet}

{#snippet iconInfo()}
  <circle cx="12" cy="12" r="10" />
  <path d="M12 16v-4" />
  <path d="M12 8h.01" />
{/snippet}

{#snippet iconCloud()}
  <path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9" />
{/snippet}

{#snippet iconPlus()}
  <path d="M5 12h14" />
  <path d="M12 5v14" />
{/snippet}

{#snippet iconEllipsis()}
  <circle cx="12" cy="12" r="1" />
  <circle cx="19" cy="12" r="1" />
  <circle cx="5" cy="12" r="1" />
{/snippet}

{#snippet iconDownload()}
  <path d="M12 15V3" />
  <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
  <path d="m7 10 5 5 5-5" />
{/snippet}

{#snippet iconLock()}
  <rect width="18" height="11" x="3" y="11" rx="2" ry="2" />
  <path d="M7 11V7a5 5 0 0 1 10 0v4" />
{/snippet}

{#snippet iconChevronDown()}
  <path d="m6 9 6 6 6-6" />
{/snippet}

{#snippet iconChevronRight()}
  <path d="m9 18 6-6-6-6" />
{/snippet}

{#snippet iconChevronUp()}
  <path d="m18 15-6-6-6 6" />
{/snippet}

{#snippet iconChevronsDownUp()}
  <path d="m7 20 5-5 5 5" />
  <path d="m7 4 5 5 5-5" />
{/snippet}

{#snippet iconChevronsUpDown()}
  <path d="m7 15 5 5 5-5" />
  <path d="m7 9 5-5 5 5" />
{/snippet}

{#snippet iconPanelLeft(name: LucideName, paneFilled: boolean)}
  <rect width="18" height="18" x="3" y="3" rx="2" />
  <path d={name === "panel-left" ? "M9 3v18" : "M15 3v18"} />
  {#if paneFilled}
    <path fill="currentColor" stroke="none" d={name === "panel-left"
      ? "M9 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h4Z"
      : "M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4Z"} />
  {/if}
{/snippet}

{#snippet iconChevronLeft()}
  <path d="m15 18-6-6 6-6" />
{/snippet}

{#snippet iconGitBranchPlus()}
  <path d="M6 3v12" />
  <path d="M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6" />
  <path d="M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6" />
  <path d="M15 6a9 9 0 0 0-9 9" />
  <path d="M18 15v6" />
  <path d="M21 18h-6" />
{/snippet}

{#snippet iconCodeXml()}
  <path d="m18 16 4-4-4-4" />
  <path d="m6 8-4 4 4 4" />
  <path d="m14.5 4-5 16" />
{/snippet}

{#snippet iconSearch()}
  <path d="m21 21-4.34-4.34" />
  <circle cx="11" cy="11" r="8" />
{/snippet}

{#snippet iconX()}
  <path d="M18 6 6 18" />
  <path d="m6 6 12 12" />
{/snippet}

{#snippet iconRefreshCw()}
  <path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" />
  <path d="M21 3v5h-5" />
  <path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" />
  <path d="M8 16H3v5" />
{/snippet}

{#snippet iconArrowDown()}
  <path d="M12 5v14" />
  <path d="m19 12-7 7-7-7" />
{/snippet}

{#snippet iconArrowUp()}
  <path d={lucideArrowUp} />
{/snippet}

{#snippet iconUpload()}
  <path d="M12 3v12" />
  <path d="m17 8-5-5-5 5" />
  <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
{/snippet}

{#snippet iconExternalLink()}
  <path d="M15 3h6v6" />
  <path d="M10 14 21 3" />
  <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
{/snippet}

{#snippet iconUndo2()}
  <path d="M9 14 4 9l5-5" />
  <path d="M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5 5.5 5.5 0 0 1-5.5 5.5H11" />
{/snippet}

{#snippet iconLifeBuoy()}
  <circle cx="12" cy="12" r="10" />
  <path d="m4.93 4.93 4.24 4.24" />
  <path d="m14.83 9.17 4.24-4.24" />
  <path d="m14.83 14.83 4.24 4.24" />
  <path d="m9.17 14.83-4.24 4.24" />
  <circle cx="12" cy="12" r="4" />
{/snippet}

{#snippet iconTerminal()}
  <path d="M12 19h8" />
  <path d="m4 17 6-6-6-6" />
{/snippet}

{#snippet iconSquareCheck()}
  <rect width="18" height="18" x="3" y="3" rx="2" />
  <path d="m16 9-5.5 5.5L8 12" />
{/snippet}

{#snippet iconSquareMinus()}
  <rect width="18" height="18" x="3" y="3" rx="2" />
  <path d="M8 12h8" />
{/snippet}

{#snippet iconListPlus()}
  <path d="M16 5H3" />
  <path d="M11 12H3" />
  <path d="M16 19H3" />
  <path d="M18 9v6" />
  <path d="M21 12h-6" />
{/snippet}

{#snippet iconListChecks()}
  <path d="M13 5h8" />
  <path d="M13 12h8" />
  <path d="M13 19h8" />
  <path d="m3 17 2 2 4-4" />
  <path d="m3 7 2 2 4-4" />
{/snippet}

{#snippet iconTrash2()}
  <path d="M10 11v6" />
  <path d="M14 11v6" />
  <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
  <path d="M3 6h18" />
  <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
{/snippet}

{#snippet iconCopy()}
  <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
  <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
{/snippet}

{#snippet iconAlignLeft()}
  <path d="M21 5H3" />
  <path d="M15 12H3" />
  <path d="M17 19H3" />
{/snippet}

{#snippet iconPilcrow()}
  <path d="M13 4v16M17 4v16M19 4H9.5a4.5 4.5 0 0 0 0 9H13" />
{/snippet}

{#snippet iconSpace()}
  <path d="M22 17v1c0 .5-.5 1-1 1H3c-.5 0-1-.5-1-1v-1" />
{/snippet}

{#snippet iconWrapText()}
  <path d="m16 16-3 3 3 3" />
  <path d="M3 12h14.5a1 1 0 0 1 0 7H13" />
  <path d="M3 19h6" />
  <path d="M3 5h18" />
{/snippet}

{#snippet iconText()}
  <path d="M21 5H3" />
  <path d="M15 12H3" />
  <path d="M17 19H3" />
{/snippet}

{#snippet iconColumns2(name: LucideName)}
  <rect width="18" height="18" x="3" y="3" rx="2" />
  <path d={name === "columns-3" ? "M9 3v18M15 3v18" : name === "columns-2" ? "M12 3v18" : "M3 12h18"} />
{/snippet}

{#snippet iconFoldVertical(name: LucideName)}
  <path d="M12 22v-6" />
  <path d="M12 8V2" />
  <path d="M4 12H2" />
  <path d="M10 12H8" />
  <path d="M16 12h-2" />
  <path d="M22 12h-2" />
  <path d={name === "fold-vertical" ? "m15 19-3-3-3 3" : "m15 19-3 3-3-3"} />
  <path d={name === "fold-vertical" ? "m15 5-3 3-3-3" : "m15 5-3-3-3 3"} />
{/snippet}

{#snippet iconImage()}
  <rect width="18" height="18" x="3" y="3" rx="2" ry="2" />
  <circle cx="9" cy="9" r="2" />
  <path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />
{/snippet}

{#snippet iconCornerDownLeft()}
  <path d="M20 4v7a4 4 0 0 1-4 4H4" />
  <path d="m9 10-5 5 5 5" />
{/snippet}

{#snippet iconArrowRightToLine()}
  <path d="M17 12H3" />
  <path d="m11 18 6-6-6-6" />
  <path d="M21 5v14" />
{/snippet}

{#snippet iconPencil()}
  <path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z" />
  <path d="m15 5 4 4" />
{/snippet}

{#snippet iconFile()}
  <path d="M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z" />
  <path d="M14 2v5a1 1 0 0 0 1 1h5" />
{/snippet}

{#snippet iconUser()}
  <path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2" />
  <circle cx="12" cy="7" r="4" />
{/snippet}

{#snippet iconArrowRight()}
  <path d="M5 12h14" />
  <path d="m12 5 7 7-7 7" />
{/snippet}

{#snippet iconCircleCheck()}
  <circle cx="12" cy="12" r="10" />
  <path d="m16 9-5.5 5.5L8 12" />
{/snippet}

{#snippet iconGitMerge()}
  <circle cx="18" cy="18" r="3" />
  <circle cx="6" cy="6" r="3" />
  <path d="M6 21V9a9 9 0 0 0 9 9" />
{/snippet}

{#snippet iconGitGraph()}
  <circle cx="5" cy="6" r="3" />
  <path d="M5 9v6" />
  <circle cx="5" cy="18" r="3" />
  <path d="M12 3v18" />
  <circle cx="19" cy="6" r="3" />
  <path d="M16 15.7A9 9 0 0 0 19 9" />
{/snippet}

{#snippet iconSplit()}
  <path d="M16 3h5v5" />
  <path d="M8 3H3v5" />
  <path d="M12 22v-8.3a4 4 0 0 0-1.172-2.872L3 3" />
  <path d="m15 9 6-6" />
{/snippet}

{#snippet iconFileDown()}
  <path d="M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z" />
  <path d="M14 2v5a1 1 0 0 0 1 1h5" />
  <path d="M12 18v-6" />
  <path d="m9 15 3 3 3-3" />
{/snippet}

{#snippet iconCherry()}
  <path d="M2 17a5 5 0 0 0 10 0c0-2.76-2.5-5-5-3-2.5-2-5 .24-5 3" />
  <path d="M12 17a5 5 0 0 0 10 0c0-2.76-2.5-5-5-3-2.5-2-5 .24-5 3" />
  <path d="M7 14c3.22-2.91 4.29-8.75 5-12 1.66 2.38 4.94 9 5 12" />
  <path d="M22 9c-4.29 0-7.14-2.33-10-7 5.71 0 10 4.67 10 7" />
{/snippet}

{#snippet iconRotateCcw()}
  <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
  <path d="M3 3v5h5" />
{/snippet}

{#snippet iconGitCompareArrows()}
  <circle cx="5" cy="6" r="3" />
  <path d="M12 6h5a2 2 0 0 1 2 2v7" />
  <path d="m15 9-3-3 3-3" />
  <circle cx="19" cy="18" r="3" />
  <path d="M12 18H7a2 2 0 0 1-2-2V9" />
  <path d="m9 15 3 3-3 3" />
{/snippet}

{#snippet iconArchiveRestore()}
  <path d="M12 13v8" />
  <path d="M20 8v11a2 2 0 0 1-2 2h-2" />
  <path d="M4 8v11a2 2 0 0 0 2 2h2" />
  <path d="m9 16 3-3 3 3" />
  <rect x="2" y="3" width="20" height="5" rx="1" />
{/snippet}

{#snippet iconEyeOff()}
  <path d="M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.8 10.8 0 0 1-1.444 2.49" />
  <path d="M14.084 14.158a3 3 0 0 1-4.242-4.242" />
  <path d="M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143" />
  <path d="m2 2 20 20" />
{/snippet}

{#snippet iconFolderOpen()}
  <path d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2" />
{/snippet}

{#snippet iconDatabase()}
  <ellipse cx="12" cy="5" rx="9" ry="3" />
  <path d="M3 5v14a9 3 0 0 0 18 0V5" />
  <path d="M3 12a9 3 0 0 0 18 0" />
{/snippet}

{#snippet iconSearchCode()}
  <path d="m13 13.5 2-2.5-2-2.5" />
  <path d="m21 21-4.3-4.3" />
  <path d="M9 8.5 7 11l2 2.5" />
  <circle cx="11" cy="11" r="8" />
{/snippet}

{#snippet iconKeyRound()}
  <path d="M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z" />
  <circle cx="16.5" cy="7.5" r=".5" fill="currentColor" />
{/snippet}

{#snippet iconCloudOff()}
  <path d="M10.94 5.274A7 7 0 0 1 15.71 10h1.79a4.5 4.5 0 0 1 4.222 6.057" />
  <path d="M18.796 18.81A4.5 4.5 0 0 1 17.5 19H9A7 7 0 0 1 5.79 5.78" />
  <path d="m2 2 20 20" />
{/snippet}

{#snippet iconWebhook()}
  <path d="M18 16.98h-5.99c-1.1 0-1.95.94-2.48 1.9A4 4 0 0 1 2 17c.01-.7.2-1.4.57-2" />
  <path d="m6 17 3.13-5.78c.53-.97.1-2.18-.5-3.1a4 4 0 1 1 6.89-4.06" />
  <path d="m12 6 3.13 5.73C15.66 12.7 16.9 13 18 13a4 4 0 0 1 0 8" />
{/snippet}

{#snippet iconFolderGit2()}
  <path d="M18 19a5 5 0 0 1-5-5v8" />
  <path d="M9 20H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H20a2 2 0 0 1 2 2v5" />
  <circle cx="13" cy="12" r="2" />
  <circle cx="20" cy="19" r="2" />
{/snippet}

{#snippet iconLockOpen()}
  <rect width="18" height="11" x="3" y="11" rx="2" ry="2" />
  <path d="M7 11V7a5 5 0 0 1 9.9-1" />
{/snippet}

{#snippet iconLogOut()}
  <path d="m16 17 5-5-5-5" />
  <path d="M21 12H9" />
  <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
{/snippet}

{#snippet iconLogIn()}
  <path d="m10 17 5-5-5-5" />
  <path d="M15 12H3" />
  <path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4" />
{/snippet}

{#snippet iconPause()}
  <rect x="14" y="3" width="5" height="18" rx="1" />
  <rect x="5" y="3" width="5" height="18" rx="1" />
{/snippet}

{#snippet iconPlay()}
  <path d="M7.75 5 18.25 12 7.75 19Z" fill="currentColor" />
{/snippet}

{#snippet iconCalendarDays()}
  <path d="M8 2v3" />
  <path d="M16 2v3" />
  <rect x="3" y="3" width="18" height="18" rx="2" />
  <path d="M3 9h18" />
  <path d="M8 13h.01" />
  <path d="M12 13h.01" />
  <path d="M16 13h.01" />
  <path d="M8 17h.01" />
  <path d="M12 17h.01" />
  <path d="M16 17h.01" />
{/snippet}

{#snippet iconListOrdered()}
  <path d="M11 5h10" />
  <path d="M11 12h10" />
  <path d="M11 19h10" />
  <path d="M4 4h1v5" />
  <path d="M4 9h2" />
  <path d="M6.5 20H3.4c0-1 2.6-1.925 2.6-3.5a1.5 1.5 0 0 0-2.6-1.02" />
{/snippet}

{#snippet iconLightbulb()}
  <path d="M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5" />
  <path d="M9 18h6" />
  <path d="M10 22h4" />
{/snippet}

{#snippet iconTarget()}
  <circle cx="12" cy="12" r="10" />
  <circle cx="12" cy="12" r="6" />
  <circle cx="12" cy="12" r="2" />
{/snippet}

{#snippet iconListX()}
  <path d="M16 5H3" />
  <path d="M11 12H3" />
  <path d="M16 19H3" />
  <path d="m15.5 9.5 5 5" />
  <path d="m20.5 9.5-5 5" />
{/snippet}

{#snippet iconActivity()}
  <path d="M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2" />
{/snippet}

{#snippet iconClock()}
  <circle cx="12" cy="12" r="10" />
  <path d="M12 6v6l4 2" />
{/snippet}

{#snippet iconRotateCw()}
  <path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" />
  <path d="M21 3v5h-5" />
{/snippet}

{#snippet iconCircleStop()}
  <circle cx="12" cy="12" r="10" />
  <rect x="9" y="9" width="6" height="6" rx="1" />
{/snippet}

{#snippet iconArrowLeftRight()}
  <path d="M8 3 4 7l4 4" />
  <path d="M4 7h16" />
  <path d="m16 21 4-4-4-4" />
  <path d="M20 17H4" />
{/snippet}

{#snippet iconCornerUpRight()}
  <path d="m15 14 5-5-5-5" />
  <path d="M4 20v-7a4 4 0 0 1 4-4h12" />
{/snippet}

{#snippet iconFileText()}
  <path d="M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z" />
  <path d="M14 2v5a1 1 0 0 0 1 1h5" />
  <path d="M10 9H8" />
  <path d="M16 13H8" />
  <path d="M16 17H8" />
{/snippet}

{#snippet iconCircleDashed()}
  <path d="M10.1 2.182a10 10 0 0 1 3.8 0" />
  <path d="M13.9 21.818a10 10 0 0 1-3.8 0" />
  <path d="M17.609 3.721a10 10 0 0 1 2.69 2.7" />
  <path d="M2.182 13.9a10 10 0 0 1 0-3.8" />
  <path d="M20.279 17.609a10 10 0 0 1-2.7 2.69" />
  <path d="M21.818 10.1a10 10 0 0 1 0 3.8" />
  <path d="M3.721 6.391a10 10 0 0 1 2.7-2.69" />
  <path d="M6.391 20.279a10 10 0 0 1-2.69-2.7" />
{/snippet}

{#snippet iconCircleAlert()}
  <circle cx="12" cy="12" r="10" />
  <line x1="12" x2="12" y1="8" y2="12" />
  <line x1="12" x2="12.01" y1="16" y2="16" />
{/snippet}

{#snippet iconCircleX()}
  <circle cx="12" cy="12" r="10" />
  <path d="m15 9-6 6" />
  <path d="m9 9 6 6" />
{/snippet}

{#snippet iconMinimize2()}
  <path d="m14 10 7-7" />
  <path d="M20 10h-6V4" />
  <path d="m3 21 7-7" />
  <path d="M4 14h6v6" />
{/snippet}

{#snippet iconMaximize2()}
  <path d="M15 3h6v6" />
  <path d="m21 3-7 7" />
  <path d="m3 21 7-7" />
  <path d="M9 21H3v-6" />
{/snippet}

{#snippet iconSlidersHorizontal()}
  <path d="M10 5H3" />
  <path d="M12 19H3" />
  <path d="M14 3v4" />
  <path d="M16 17v4" />
  <path d="M21 12h-9" />
  <path d="M21 19h-5" />
  <path d="M21 5h-7" />
  <path d="M8 10v4" />
  <path d="M8 12H3" />
{/snippet}

{#snippet iconCalendar()}
  <path d="M8 2v3" />
  <path d="M16 2v3" />
  <rect x="3" y="3" width="18" height="18" rx="2" />
  <path d="M3 9h18" />
{/snippet}

{#snippet iconArrowUpRight()}
  <path d="M7 7h10v10" />
  <path d="M7 17 17 7" />
{/snippet}

{#snippet iconArrowUpFromLine()}
  <path d="m18 9-6-6-6 6" />
  <path d="M12 3v14" />
  <path d="M5 21h14" />
{/snippet}

{#snippet iconMoveRight()}
  <path d="m18 8 4 4-4 4" />
  <path d="M2 12h20" />
{/snippet}

{#snippet iconShieldAlert()}
  <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" />
  <path d="M12 8v4" />
  <path d="M12 16h.01" />
{/snippet}

{#snippet iconFolderPlus()}
  <path d="M12 10v6" />
  <path d="M9 13h6" />
  <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
{/snippet}

{#snippet iconFolderSearch()}
  <path d="M10.7 20H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H20a2 2 0 0 1 2 2v4.1" />
  <path d="m21 21-1.9-1.9" />
  <circle cx="17" cy="17" r="3" />
{/snippet}

{#snippet iconLink()}
  <path d="m11 6 1.5-1.5a5 5 0 0 1 8.415 3.51A5 5 0 0 1 19.5 11.5L18 13" />
  <path d="m13 18-1.5 1.5a5 5 0 0 1-8.415-3.51A5 5 0 0 1 4.5 12.5L6 11" />
  <path d="m9 15 6-6" />
{/snippet}

{#snippet iconImageOff()}
  <line x1="2" x2="22" y1="2" y2="22" />
  <path d="M10.41 10.41a2 2 0 1 1-2.83-2.83" />
  <line x1="13.5" x2="6" y1="13.5" y2="21" />
  <line x1="18" x2="21" y1="12" y2="15" />
  <path d="M3.59 3.59A2 2 0 0 0 3 5v14a2 2 0 0 0 2 2h14c.55 0 1.052-.22 1.41-.59" />
  <path d="M21 15V5a2 2 0 0 0-2-2H9" />
{/snippet}

{#snippet iconImagePlus()}
  <path d="M16 5h6" />
  <path d="M19 2v6" />
  <path d="M21 11.5V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h7.5" />
  <path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />
  <circle cx="9" cy="9" r="2" />
{/snippet}

{#snippet iconFileJson()}
  <path d="M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z" />
  <path d="M14 2v5a1 1 0 0 0 1 1h5" />
  <path d="M10 12a1 1 0 0 0-1 1v1a1 1 0 0 1-1 1 1 1 0 0 1 1 1v1a1 1 0 0 0 1 1" />
  <path d="M14 18a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1 1 1 0 0 1-1-1v-1a1 1 0 0 0-1-1" />
{/snippet}

{#snippet iconList()}
  <path d="M3 5h.01" />
  <path d="M3 12h.01" />
  <path d="M3 19h.01" />
  <path d="M8 5h13" />
  <path d="M8 12h13" />
  <path d="M8 19h13" />
{/snippet}

{#snippet iconCircleEllipsis()}
  <circle cx="12" cy="12" r="10" />
  <path d="M17 12h.01" />
  <path d="M12 12h.01" />
  <path d="M7 12h.01" />
{/snippet}

{#snippet iconGripVertical()}
  <circle cx="9" cy="12" r="1" />
  <circle cx="9" cy="5" r="1" />
  <circle cx="9" cy="19" r="1" />
  <circle cx="15" cy="12" r="1" />
  <circle cx="15" cy="5" r="1" />
  <circle cx="15" cy="19" r="1" />
{/snippet}

{#snippet iconMessageSquarePlus()}
  <path d="M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z" />
  <path d="M12 8v6" />
  <path d="M9 11h6" />
{/snippet}

{#snippet iconMessageSquare()}
  <path d="M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z" />
{/snippet}

{#snippet iconMinus()}
  <path d="M5 12h14" />
{/snippet}

{#snippet iconEqual()}
  <line x1="5" x2="19" y1="9" y2="9" />
  <line x1="5" x2="19" y1="15" y2="15" />
{/snippet}

{#snippet iconSquarePlay()}
  <rect x="3" y="3" width="18" height="18" rx="2" />
  <path d="M9 9.003a1 1 0 0 1 1.517-.859l4.997 2.997a1 1 0 0 1 0 1.718l-4.997 2.997A1 1 0 0 1 9 14.996z" />
{/snippet}

{#snippet iconBinary()}
  <rect x="14" y="14" width="4" height="6" rx="2" />
  <rect x="6" y="4" width="4" height="6" rx="2" />
  <path d="M6 20h4" />
  <path d="M14 10h4" />
  <path d="M6 14h2v6" />
  <path d="M14 4h2v6" />
{/snippet}

{#snippet iconArrowLeft()}
  <path d="m12 19-7-7 7-7" />
  <path d="M19 12H5" />
{/snippet}

{#snippet iconGitCommitVertical()}
  <path d="M12 3v6" />
  <circle cx="12" cy="12" r="3" />
  <path d="M12 15v6" />
{/snippet}

{#snippet iconDot()}
  <circle cx="12" cy="12" r="1" />
{/snippet}

<style>
  svg { flex: none; }
</style>

{#snippet iconFilePlus()}
  <path d="M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z" />
  <path d="M14 2v5a1 1 0 0 0 1 1h5" />
  <path d="M9 15h6" />
  <path d="M12 18v-6" />
{/snippet}

{#snippet iconFilePen()}
  <path d="M12.659 22H18a2 2 0 0 0 2-2V8a2.4 2.4 0 0 0-.706-1.706l-3.588-3.588A2.4 2.4 0 0 0 14 2H6a2 2 0 0 0-2 2v9.34" />
  <path d="M14 2v5a1 1 0 0 0 1 1h5" />
  <path d="M10.378 12.622a1 1 0 0 1 3 3.003L8.36 20.637a2 2 0 0 1-.854.506l-2.867.837a.5.5 0 0 1-.62-.62l.836-2.869a2 2 0 0 1 .506-.853z" />
{/snippet}

{#snippet iconFileMinus()}
  <path d="M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z" />
  <path d="M14 2v5a1 1 0 0 0 1 1h5" />
  <path d="M9 15h6" />
{/snippet}

{#snippet iconTextCursorInput()}
  <path d="M12 20h-1a2 2 0 0 1-2-2 2 2 0 0 1-2 2H6" />
  <path d="M13 8h7a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2h-7" />
  <path d="M5 16H4a2 2 0 0 1-2-2v-4a2 2 0 0 1 2-2h1" />
  <path d="M6 4h1a2 2 0 0 1 2 2 2 2 0 0 1 2-2h1" />
  <path d="M9 6v12" />
{/snippet}

{#snippet iconFileQuestion()}
  <path d="M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z" />
  <path d="M9 9.5a3 2.5 0 0 1 6 0c0 2-2 2-3 3.5" />
  <path d="M12 17h.01" />
{/snippet}

{#snippet iconFileWarning()}
  <path d="M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z" />
  <path d="M12 9v4" />
  <path d="M12 17h.01" />
{/snippet}
