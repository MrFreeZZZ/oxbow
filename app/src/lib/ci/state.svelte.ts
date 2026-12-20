import type { api as repoApi } from "../api";
import type { CiError, CiJob, CiSummary, CiTarget, CiWorkflow, JobKey, RunDetail, RunKey, RunSummary } from "./types";
import { filterRuns, emptyFilters, type CiFilters } from "./filters";
import { latestFailures } from "./summary";
import { nextDelayMs, sharedSummary, PollBudget, type PollContext } from "./poll";
import { chooseJob, mergePage, revealStage, sameRun, sameTarget } from "./selection";

const budget = new PollBudget();
const busy = (row: RunSummary) => row.status === "running" || row.status === "queued";
const messages: Partial<Record<CiError, string>> = {
  signedOut: "Sign in to this project’s provider in Settings.",
  forbidden: "You don’t have access to this project.",
  offline: "Offline. Check your connection and try again.",
  rateLimited: "The provider’s request limit was reached. Oxbow will retry automatically.",
  notFound: "This run is no longer available.",
  stale: "The project or account changed. Refresh to choose a project.",
  unsupported: "This provider does not support this request.",
};

type LogPosition = {
  identity: string;
  line?: number;
  step?: number;
  follow: boolean;
  wrap: boolean;
  full: boolean;
  focused: boolean;
};

export interface CiPosition {
  log?: LogPosition;
  generation: number;
  filters: CiFilters;
  run: string | null;
  job: string | null;
  pinned: number | null;
  collapsed: string[];
  compactDetail: boolean;
  scrollTop: number;
}

export class CiState {
  constructor(readonly api: typeof repoApi) {}

  targets = $state.raw<CiTarget[]>([]);
  target = $state.raw<CiTarget | null>(null);
  label = $derived(this.target?.provider === "gitlab" ? "Pipelines" : this.target ? "Actions" : "CI");
  summary = $state.raw<CiSummary | null>(null);
  runs = $state.raw<RunSummary[]>([]);
  workflows = $state.raw<CiWorkflow[]>([]);
  filters = $state.raw(emptyFilters());
  visible = $derived(filterRuns(this.runs, this.filters));
  failures = $derived(latestFailures(this.runs));
  detail = $state.raw<RunDetail | null>(null);
  job = $state.raw<CiJob | null>(null);
  pinned = $state<number | null>(null);
  collapsed = $state.raw<string[]>([]);
  compactDetail = $state(false);
  scrollTop = $state(0);
  updatedAt = $state<number | null>(null);
  loading = $state(false);
  loadingDetail = $state(false);
  loadingOlder = $state(false);
  error = $state("");
  detailError = $state("");
  #cursor = $state<string | null>(null);
  hasMore = $derived(!!this.#cursor);
  #run = $state<string | null>(null);
  selected = $derived(this.visible.find(row => row.key.id === this.#run) ?? null);
  #generation = $state(0);
  #detailRequest = 0;
  navigation = 0;
  #job: JobKey | null = null;
  #context: Omit<PollContext, "busy"> = { active: false, hidden: true, ci: false };
  #timer?: ReturnType<typeof setTimeout>;
  #reading?: Promise<void>;
  #discovering?: Promise<void>;
  #etag?: string;
  #firstRunning = 0;
  #older = false;
  #explicit = false;
  #workflowsRead = false;
  #backoff = 0;
  #watching = new Set<string>();
  #stagePoll = 0;
  #stages = $state.raw(new Map<string, { row: RunSummary; jobs: CiJob[]; poll: number }>());
  #pendingStage = false;

  /** Only the tab holding this generation can publish private data. */
  #reset() {
    clearTimeout(this.#timer);
    this.#generation++;
    this.#historyRequest++;
    this.historyState = "idle";
    this.#detailRequest++;
    if (this.target) void this.api.stopReads(["ci-previous-jobs", "ci-download", "ci-related", "ci-resolve", "ci-refs", "ci-inputs", "ci-summary", "ci-runs", "ci-detail", "ci-stage-jobs", "ci-workflows", "ci-log", "ci-artifacts"]).catch(() => {});
    this.#reading = this.#discovering = undefined;
    this.restoredLog = this.captureLog = undefined;
    this.#etag = undefined;
    this.#firstRunning = 0;
    this.#older = this.#workflowsRead = this.#pendingStage = this.#explicit = false;
    this.#watching.clear();
    this.#stages = new Map();
    this.#backoff = 0;
    this.target = this.summary = this.detail = this.job = null;
    this.#cursor = this.#run = this.#job = this.pinned = this.updatedAt = null;
    this.runs = [];
    this.workflows = [];
    this.filters = emptyFilters();
    this.collapsed = [];
    this.scrollTop = 0;
    this.compactDetail = this.loading = this.loadingDetail = this.loadingOlder = false;
    this.error = this.detailError = "";
  }

  clear() {
    this.#reset();
    this.targets = [];
  }

  discover() {
    if (this.#discovering) return this.#discovering;
    const generation = this.#generation;
    this.#discovering = this.api.ciTargets().then(targets => {
      if (generation !== this.#generation) return;
      const previous = this.target;
      const found = targets.find(t => previous && sameTarget(previous, { ...t, projectId: previous.projectId }));
      if (!found && previous) this.#reset();
      this.targets = targets.map(t => t === found && previous ? previous : t);
      if (!this.target && targets.length === 1) this.choose(targets[0]);
      else if (!targets.length) this.error = "No CI project is available for this repository.";
      else if (!this.target) this.error = "";
    }, () => {
      if (generation !== this.#generation) return;
      this.clear();
      this.error = "Couldn’t read this repository’s CI projects.";
    }).finally(() => {
      if (generation === this.#generation) this.#discovering = undefined;
    });
    return this.#discovering;
  }

  choose(target: CiTarget) {
    if (!this.targets.includes(target) || this.target === target) return;
    this.#reset();
    this.target = target;
    if (!target.account) this.error = messages.signedOut!;
    else void this.refresh();
  }

  context(next: Omit<PollContext, "busy">) {
    const prev = this.#context;
    this.#context = next;
    if (next.active && !next.hidden && (!prev.active || prev.hidden || next.ci && !prev.ci)) {
      void this.refresh();
    } else this.#schedule();
  }

  get #shown() {
    return this.#context.ci && this.#context.active && !this.#context.hidden;
  }

  #schedule() {
    clearTimeout(this.#timer);
    if (!this.target?.account || this.#reading) return;
    const active = !!this.summary?.running || !!this.summary?.queued || this.runs.some(busy);
    const delay = Math.max(nextDelayMs({ ...this.#context, busy: active }), budget.wait(this.target), this.#backoff);
    this.#timer = setTimeout(() => void this.refresh(false), Math.min(delay, 2_147_483_647));
  }

  #problem(error: unknown) {
    const kind = String(error) as CiError;
    if (kind === "stale" || kind === "signedOut" || kind === "forbidden") {
      this.clear();
    } else if (kind === "rateLimited" && this.target) {
      this.#backoff = Math.min(900_000, Math.max(60_000, this.#backoff * 2)) + Math.round(Math.random() * 5000);
      budget.update(this.target, { remaining: null, retryAfter: this.#backoff / 1000, resetAt: null });
    }
    return messages[kind] ?? "Couldn’t load CI data. Try again.";
  }

  async refresh(force = true) {
    const target = this.target;
    if (!target) {
      if (force) await this.discover();
      return;
    }
    if (!target.account) return;
    if (this.#reading) return this.#reading;
    if (this.loadingOlder) return this.#schedule();
    if (budget.wait(target)) {
      this.error = messages.rateLimited!;
      this.#schedule();
      return;
    }
    clearTimeout(this.#timer);
    const generation = this.#generation;
    this.loading = true;
    this.#reading = this.#read(target, generation, force).catch(err => {
      if (this.#generation !== generation) return;
      if (err === "notFound") this.clear();
      this.error = this.#problem(err);
      if (this.summary) this.summary = { ...this.summary, fresh: false };
    }).finally(() => {
      if (this.#generation !== generation) return;
      this.loading = false;
      this.#reading = undefined;
      this.#schedule();
    });
    return this.#reading;
  }

  async #read(target: CiTarget, generation: number, force: boolean) {
    if (target.projectId === target.path) {
      const projectId = await this.api.ciResolve(target);
      if (this.#generation !== generation) return;
      const resolved = { ...target, projectId };
      this.targets = this.targets.map(t => t === target ? resolved : t);
      this.target = target = resolved;
    }
    const summary = await sharedSummary(target, () => this.api.ciSummary(target));
    if (this.#generation !== generation) return;
    budget.update(target, summary.rateLimit);
    this.summary = summary;
    // A fast failure and recovery can both fall between polls without changing the count.
    {
      if (budget.wait(target)) { this.error = messages.rateLimited!; return; }
      const page = await this.api.ciRuns(target, {}, null, force ? undefined : this.#etag);
      if (generation !== this.#generation) return;
      budget.update(target, page.rateLimit);
      this.#stagePoll++;
      if (!page.unchanged) {
        this.#etag = page.etag ?? undefined;
        this.#firstRunning = page.items.filter(row => row.status === "running").length;
        const older = this.#older ? this.runs : this.runs.filter(row => row.key.id === this.#run);
        let rows = mergePage(this.runs, page.items, false);
        if (older.length) rows = mergePage(rows, older, true);
        if (!this.#older) this.#cursor = page.nextCursor;
        this.runs = rows;
      }
    }
    // Equal totals do not identify which runs are active outside the refreshed first page.
    if (this.#shown && summary.complete && summary.running !== null && !budget.wait(target) &&
        (this.#firstRunning !== summary.running || this.runs.filter(r => r.status === "running").length !== summary.running)) {
      let active: RunSummary[] = [];
      let cursor: string | null = null;
      for (let n = 0; n < 10 && active.length < summary.running && !budget.wait(target); n++) {
        const page = await this.api.ciRuns(target, { status: "running" }, cursor);
        if (generation !== this.#generation) return;
        budget.update(target, page.rateLimit);
        active = mergePage(active, page.items.filter(r => r.status === "running"), true);
        if (!page.nextCursor || cursor === page.nextCursor || active.length >= 300) break;
        cursor = page.nextCursor;
      }
      if (active.length === summary.running) {
        const ids = new Set(active.map(r=>r.key.id));
        // Keep the watched row until its detail supplies the terminal status.
        const retained = this.runs.filter(r => r.key.id === this.#run || r.status !== "running" || ids.has(r.key.id));
        this.runs = mergePage(retained, active, "active");
      }
    }
    this.error = "";
    this.#backoff = 0;
    this.updatedAt = Date.now();
    if (!this.#shown || budget.wait(target)) return;
    const detail = this.#syncSelection(force);
    if (target.provider === "github" && (force || !this.#workflowsRead)) {
      try {
        const workflows = await this.api.ciWorkflows(target);
        if (generation !== this.#generation) return;
        this.workflows = workflows;
        this.#workflowsRead = true;
        if (this.filters.workflowId && !workflows.some(w => w.id === this.filters.workflowId)) {
          this.setFilters({ workflowId: "" });
        }
      } catch (err) {
        if (generation === this.#generation && (force || err === "stale")) this.error = this.#problem(err);
      }
    }
    await detail;
    if (generation === this.#generation) void this.#loadStages();
  }

  async loadOlder() {
    if (this.loadingOlder || !this.#cursor || !this.target || budget.wait(this.target)) return;
    const generation = this.#generation;
    this.loadingOlder = true;
    try {
      await this.#reading;
      if (generation !== this.#generation || !this.target || !this.#cursor || budget.wait(this.target)) return;
      const page = await this.api.ciRuns(this.target, {}, this.#cursor);
      if (generation !== this.#generation) return;
      budget.update(this.target, page.rateLimit);
      this.#cursor = page.nextCursor;
      this.#older = true;
      this.runs = mergePage(this.runs, page.items, true);
      await this.#syncSelection(false);
    } catch (err) {
      if (generation === this.#generation) this.error = this.#problem(err);
    } finally {
      if (generation === this.#generation) this.loadingOlder = false;
    }
  }

  setFilters(partial: Partial<CiFilters>) {
    this.navigation++;
    this.#explicit = false;
    this.filters = { ...this.filters, ...partial };
    this.scrollTop = 0;
    this.compactDetail = false;
    // A quick filter can be applied while returning from another view or an inactive window.
    if (!this.selected) this.#select(this.visible[0]?.key.id ?? null);
    if (this.#shown) void this.#syncSelection(false);
  }

  clearFilters(status: CiFilters["status"] = "") {
    this.setFilters({ ...emptyFilters(), status });
  }

  async #syncSelection(force: boolean) {
    const selected = this.selected;
    if (!selected && this.#run && (this.#explicit || this.pinned)) {
      if (!this.loadingDetail && !this.detail && force) await this.#readDetail();
      return;
    }
    if (!selected) {
      this.#select(this.visible[0]?.key.id ?? null);
      if (!this.selected) return;
    }
    const previous = this.detail?.summary;
    const awaitingInput = previous?.status === "manual" || previous?.status === "waiting" ||
      this.detail?.jobs.some(j => !j.retried && (j.status === "manual" || j.status === "waiting"));
    if (!this.loadingDetail && (!previous || !this.pinned && (force || busy(previous) || awaitingInput ||
        selected?.attempt !== previous.attempt || selected?.status !== previous.status))) {
      await this.#readDetail();
    }
  }

  historyState = $state<"idle" | "loading" | "loaded" | "error">("idle");
  #historyRequest = 0;
  async previousJobs() {
    const key = this.detail?.summary.key;
    if (!key || key.target.provider !== "gitlab" || !this.detail || this.historyState === "loading") return;
    const token = ++this.#historyRequest;
    this.historyState = "loading";
    try {
      const previous = await this.api.ciPreviousJobs(key);
      if (token !== this.#historyRequest || !this.detail || !sameRun(this.detail.summary.key, key)) return;
      const jobs = this.detail.jobs.filter(j => !j.retried);
      this.detail = { ...this.detail, jobs: [...jobs,...previous.filter(j => !jobs.some(k => k.key.id === j.key.id))] };
      this.historyState = "loaded";
    } catch (reason) {
      if (token !== this.#historyRequest) return;
      this.historyState = "error";
      if (["stale","forbidden","signedOut"].includes(String(reason))) this.error = this.#problem(reason);
    }
  }

  #select(id: string | null) {
    this.#historyRequest++;
    this.historyState = "idle";
    this.#detailRequest++;
    this.loadingDetail = false;
    this.#run = id;
    this.#explicit = false;
    this.detail = this.job = this.#job = this.pinned = null;
    this.detailError = "";
    this.collapsed = [];
  }

  async selectRun(key: RunKey, job: JobKey | null = null) {
    this.navigation++;
    if (!sameTarget(this.target, key.target)) return;
    this.compactDetail = true;
    if (this.#run === key.id && !this.pinned && this.detail) {
      if (job) this.selectJob(job);
      return;
    }
    this.#select(key.id);
    this.#job = job;
    await this.#readDetail();
  }

  async openRun(key: RunKey) {
    this.navigation++;
    if (!sameTarget(this.target, key.target)) return;
    this.filters = emptyFilters();
    this.scrollTop = 0;
    this.#select(key.id);
    this.#explicit = true;
    this.compactDetail = true;
    await this.#readDetail();
  }

  selectJob(key: JobKey) {
    this.navigation++;
    if (!sameTarget(this.target, key.run.target)) return;
    if (this.#run !== key.run.id) {
      void this.selectRun(key.run, key);
      return;
    }
    this.#job = key;
    this.compactDetail = true;
    this.job = chooseJob(this.detail?.jobs ?? [], key);
    this.collapsed = revealStage(this.collapsed, this.job);
  }

  showAttempt(attempt: number | null) {
    this.navigation++;
    this.pinned = attempt === this.selected?.attempt ? null : attempt;
    this.job = this.#job = this.detail = null;
    void this.#readDetail();
  }

  showLatestAttempt() {
    this.showAttempt(null);
  }

  toggleStage(stage: string) {
    this.collapsed = this.collapsed.includes(stage) ? this.collapsed.filter(s => s !== stage) : [...this.collapsed, stage];
  }

  async #readDetail() {
    const target = this.target;
    if (!this.#run || !target) return;
    if (budget.wait(target)) {
      this.detailError = messages.rateLimited!;
      return;
    }
    const key = { target, id: this.#run };
    const request = ++this.#detailRequest;
    this.loadingDetail = true;
    this.detailError = "";
    try {
      const detail = await this.api.ciDetail(key, this.pinned);
      if (request !== this.#detailRequest || !sameRun(key, detail.summary.key)) return;
      if (!this.pinned) {
        if (!this.runs.some(row => row.key.id === key.id)) {
          this.runs = mergePage(this.runs, [detail.summary], true);
          this.#older = true;
        } else {
          this.runs = this.runs.map(row => row.key.id === key.id && (row.attempt ?? 0) <= (detail.summary.attempt ?? 0)
            ? detail.summary : row);
        }
      }
      if (this.historyState === "loaded" && this.detail && sameRun(this.detail.summary.key,key)) {
        const previous = this.detail.jobs.filter(j => j.retried && !detail.jobs.some(k => k.key.id === j.key.id));
        detail.jobs = [...detail.jobs, ...previous];
      }
      this.detail = detail;
      const job = chooseJob(detail.jobs, this.#job);
      if (job?.key.id !== this.job?.key.id || job?.status !== this.job?.status) this.collapsed = revealStage(this.collapsed, job);
      this.job = job;
    } catch (err) {
      if (request === this.#detailRequest) {
        const message = this.#problem(err);
        if (!this.target) this.error = message;
        else this.detailError = message;
      }
    } finally {
      if (request === this.#detailRequest) this.loadingDetail = false;
    }
  }

  captureLog?: () => LogPosition;
  restoredLog?: LogPosition;

  position(): CiPosition {
    return {
      log: this.captureLog?.(), generation: this.#generation, filters: this.filters, run: this.#run, job: this.job?.key.id ?? null,
      pinned: this.pinned, collapsed: this.collapsed, compactDetail: this.compactDetail, scrollTop: this.scrollTop,
    };
  }

  restore(position: CiPosition) {
    this.navigation++;
    if (this.#generation !== position.generation || !this.target) return;
    this.restoredLog = position.log;
    this.filters = position.filters;
    if (this.#run === position.run && this.pinned === position.pinned && this.detail && this.job?.key.id === position.job) {
      this.collapsed = position.collapsed;
      this.compactDetail = position.compactDetail;
      this.scrollTop = position.scrollTop;
      return;
    }
    this.#select(position.run);
    this.#explicit = !!position.run && !this.selected;
    this.pinned = position.pinned;
    this.collapsed = position.collapsed;
    this.compactDetail = position.compactDetail;
    this.scrollTop = position.scrollTop;
    if (position.job && position.run) this.#job = {
      run: { target: this.target, id: position.run }, id: position.job, attempt: this.pinned ?? this.selected?.attempt ?? null,
    };
    void this.#readDetail();
  }

  stagesFor(row: RunSummary): Pick<RunDetail, "jobs"> | null {
    if (this.detail && sameRun(this.detail.summary.key, row.key)) return this.detail;
    return this.#stages.get(row.key.id) ?? null;
  }

  watchStages(row: RunSummary) {
    const id = row.key.id;
    this.#watching.add(id);
    void this.#loadStages();
    return () => { this.#watching.delete(id); };
  }

  // One background lane for visible GitLab rows. The selected pipeline has its own detail lane.
  async #loadStages() {
    const target = this.target;
    if (target?.provider !== "gitlab" || !this.#shown || this.#pendingStage || budget.wait(target)) return;
    const generation = this.#generation;
    this.#pendingStage = true;
    try {
      for (const id of this.#watching) {
        if (generation !== this.#generation || !this.#shown || budget.wait(target)) return;
        const row = this.runs.find(r => r.key.id === id);
        if (!row || id === this.#run) continue;
        const cached = this.#stages.get(id);
        const poll = this.#stagePoll;
        const live = busy(row) || row.status === "manual" || row.status === "waiting";
        if (cached?.row === row && (!live || cached.poll === poll)) continue;
        const jobs = await this.api.ciStageJobs(row.key);
        if (generation !== this.#generation) return;
        this.#stages = new Map(this.#stages).set(id, { row, jobs, poll });
      }
    } catch (err) {
      if (generation === this.#generation && err !== "canceled") this.error = this.#problem(err);
    } finally {
      if (generation === this.#generation) this.#pendingStage = false;
    }
  }
}
