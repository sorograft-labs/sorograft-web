// Renders a sorograft report into the page. All text from reports and files
// goes through textContent, never innerHTML.

import type { Finding, Interface, Report } from "./engine";

const RULES = "https://github.com/sorograft-labs/sorograft/blob/main/docs/rules.md";

const HEADLINES: Record<Report["verdict"], string> = {
  compatible: "Compatible: safe to upgrade",
  "needs-attention": "Needs attention: safe on chain, but clients or bindings are affected",
  breaking: "Breaking: this upgrade breaks something that works today",
};

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** Looks up a rule's documentation (Markdown), e.g. `engine.explain`. */
export type Explain = (rule: string) => string | null;

let engineVersion = "";

/** Sets the engine version shown under the findings table. */
export function setEngineVersion(v: string): void {
  engineVersion = v;
}

export function renderReport(
  target: HTMLElement,
  report: Report,
  builds: { old: Interface; new: Interface },
  showInfo: boolean,
  explain: Explain = () => null,
): void {
  target.replaceChildren();

  const banner = el("div", `verdict verdict-${report.verdict}`);
  banner.append(el("strong", undefined, HEADLINES[report.verdict]));
  banner.append(
    el("span", "counts", `${report.breaking} breaking · ${plural(report.warnings, "warning")} · ${report.info} info`),
  );
  // Opens the severity legend that sits just above the result.
  const legendButton = el("button", "explain", "What does this mean?");
  legendButton.type = "button";
  legendButton.addEventListener("click", () => {
    const legend = document.querySelector<HTMLDetailsElement>("#legend");
    if (!legend) return;
    legend.open = true;
    legend.scrollIntoView({ block: "nearest", behavior: "smooth" });
  });
  banner.append(legendButton);
  target.append(banner);

  const areas = areaBreakdown(report.findings);
  if (areas) target.append(el("p", "areas", areas));

  const sdk = (i: Interface) => (i.sdk_version ?? "not recorded").split("#")[0];
  target.append(el("p", "builds", `Deployed build: soroban-sdk ${sdk(builds.old)} · New build: soroban-sdk ${sdk(builds.new)}`));
  // A shaken spec leaves out types no function uses (a storage-only
  // DataKey, for example), so sorograft can't check them.
  const shaken = (["old", "new"] as const).filter((s) => builds[s].spec_shaking !== "none");
  if (shaken.length) {
    const which = shaken.length === 2 ? "Both builds" : shaken[0] === "old" ? "The deployed build" : "The new build";
    const note = el("p", "builds shaking");
    note.append(`${which} may leave types no function uses out of the spec, so changes to those types can't be checked. `);
    const a = el("a", undefined, "Why?");
    a.setAttribute("href", "https://github.com/sorograft-labs/sorograft/blob/main/docs/limitations.md");
    a.setAttribute("target", "_blank");
    a.setAttribute("rel", "noopener");
    note.append(a);
    target.append(note);
  }

  const shown = report.findings.filter((f) => showInfo || f.severity !== "info");
  if (shown.length === 0) {
    target.append(el("p", "empty", report.findings.length ? "Only additions (info)." : "No interface, storage or event changes."));
    target.append(renderInterfaces(builds));
    return;
  }

  const top = renderTopFinding(report, explain);
  if (top) target.append(top);

  const table = el("table", "findings");
  const head = el("tr");
  const sortable: Record<string, SortKey> = { Severity: "order", Rule: "rule", Area: "area", Subject: "subject" };
  for (const h of ["Severity", "Rule", "Area", "Subject", "What it means", ""]) {
    const th = el("th");
    th.scope = "col";
    const key = sortable[h];
    if (key) {
      // A real button in the header keeps sorting reachable by keyboard.
      const b = el("button", "sort", h);
      b.type = "button";
      b.addEventListener("click", () => sortTable(table, th, key));
      th.append(b);
      if (key === "order") th.setAttribute("aria-sort", "ascending");
    } else {
      th.textContent = h;
      if (!h) th.className = "more";
    }
    head.append(th);
  }
  table.append(el("thead"));
  table.tHead!.append(head);
  const body = el("tbody");
  shown.forEach((f, i) => {
    const tr = row(f, explain);
    tr.dataset.order = String(i).padStart(5, "0");
    tr.dataset.rule = f.rule;
    tr.dataset.area = String(AREAS.indexOf(f.area));
    tr.dataset.subject = f.subject;
    body.append(tr);
  });
  table.append(body);
  target.append(severityChips(table, shown));
  const wrap = el("div", "table-wrap");
  wrap.append(table);
  target.append(wrap);
  // Which rules ran: worth quoting when reporting a wrong verdict.
  target.append(el("p", "report-version", `Report format ${report.format_version}${engineVersion ? ` · ${engineVersion}` : ""}`));
  target.append(renderInterfaces(builds));
}

type Severity = Finding["severity"];

/** Severities whose rows are hidden; kept across re-renders. Additions
 * (info) start hidden, as the old "Show additions" checkbox did. */
const hiddenSeverities = new Set<Severity>(["info"]);

/** Hides or shows each row (and its open explanation) by severity. */
function applySeverityFilter(table: HTMLTableElement): void {
  table.querySelectorAll<HTMLTableRowElement>("tbody tr[class^='sev-']").forEach((tr) => {
    const hide = hiddenSeverities.has(tr.className.slice(4) as Severity);
    tr.hidden = hide;
    const next = tr.nextElementSibling as HTMLTableRowElement | null;
    if (next?.classList.contains("explanation")) next.hidden = hide;
  });
}

/** One toggle chip per severity present, with its count. */
function severityChips(table: HTMLTableElement, findings: Finding[]): HTMLElement {
  const bar = el("div", "sev-chips");
  bar.setAttribute("role", "group");
  bar.setAttribute("aria-label", "Show findings by severity");
  for (const sev of ["breaking", "warning", "info"] as const) {
    const n = findings.filter((f) => f.severity === sev).length;
    if (!n) continue;
    const chip = el("button", `chip sev-${sev}`, `${sev} ${n}`);
    chip.type = "button";
    chip.setAttribute("aria-pressed", String(!hiddenSeverities.has(sev)));
    chip.addEventListener("click", () => {
      if (hiddenSeverities.has(sev)) hiddenSeverities.delete(sev);
      else hiddenSeverities.add(sev);
      chip.setAttribute("aria-pressed", String(!hiddenSeverities.has(sev)));
      applySeverityFilter(table);
    });
    bar.append(chip);
  }
  applySeverityFilter(table);
  return bar;
}

function row(f: Finding, explain: Explain): HTMLTableRowElement {
  const tr = el("tr", `sev-${f.severity}`);
  tr.append(el("td", "sev", f.severity));
  const rule = el("td", "rule");
  const a = el("a", undefined, f.rule);
  a.href = `${RULES}#${f.rule.toLowerCase()}`;
  a.target = "_blank";
  a.rel = "noopener";
  rule.append(a);
  tr.append(rule);
  tr.append(el("td", "area", f.area));
  const subject = el("td", "subject");
  subject.append(breakable(f.subject));
  tr.append(subject);
  tr.append(el("td", "msg", f.message));
  const more = el("td", "more");
  const toggle = el("button", "why", "Why?");
  toggle.type = "button";
  toggle.setAttribute("aria-expanded", "false");
  toggle.addEventListener("click", () => {
    const next = tr.nextElementSibling;
    if (next?.classList.contains("explanation")) {
      next.remove();
      toggle.setAttribute("aria-expanded", "false");
      return;
    }
    const detail = el("tr", "explanation");
    const cell = el("td");
    cell.colSpan = 6;
    const doc = explain(f.rule);
    if (doc) cell.append(markdownLite(doc));
    else cell.append(el("p", undefined, "No explanation is available for this rule."));
    detail.append(cell);
    tr.after(detail);
    toggle.setAttribute("aria-expanded", "true");
  });
  more.append(toggle);
  tr.append(more);
  return tr;
}

type SortKey = "order" | "rule" | "area" | "subject";

/**
 * Sorts the findings rows by one column. Clicking the sorted column again
 * reverses it; ties keep report order. "order" is the report's own order
 * (severity first). Open explanations are closed first.
 */
function sortTable(table: HTMLTableElement, th: HTMLTableCellElement, key: SortKey): void {
  const body = table.tBodies[0];
  body.querySelectorAll("tr.explanation").forEach((r) => r.remove());
  body.querySelectorAll('button.why[aria-expanded="true"]').forEach((b) => b.setAttribute("aria-expanded", "false"));
  const dir = th.getAttribute("aria-sort") === "ascending" ? -1 : 1;
  table.tHead!.querySelectorAll("th").forEach((h) => h.removeAttribute("aria-sort"));
  th.setAttribute("aria-sort", dir === 1 ? "ascending" : "descending");
  const rows = Array.from(body.rows);
  rows.sort((a, b) => {
    const c = (a.dataset[key] ?? "").localeCompare(b.dataset[key] ?? "", undefined, { numeric: true });
    return dir * c || (a.dataset.order ?? "").localeCompare(b.dataset.order ?? "");
  });
  body.append(...rows);
}

const AREAS: Finding["area"][] = ["storage", "interface", "errors", "events"];

/**
 * "storage: 2 breaking · interface: 2 breaking, 1 warning · …", areas in
 * report order, skipping areas with no breaking or warning findings.
 * Empty when there is nothing to break down.
 */
export function areaBreakdown(findings: Finding[]): string {
  return AREAS.map((area) => {
    const inArea = findings.filter((f) => f.area === area && !f.allowed);
    const b = inArea.filter((f) => f.severity === "breaking").length;
    const w = inArea.filter((f) => f.severity === "warning").length;
    const parts = [b ? `${b} breaking` : "", w ? plural(w, "warning") : ""].filter(Boolean);
    return parts.length ? `${area}: ${parts.join(", ")}` : "";
  })
    .filter(Boolean)
    .join(" · ");
}

/** The "**What to do:** …" paragraph of a rule's documentation, if any. */
export function whatToDo(doc: string): string | null {
  const para = doc.split(/\n\s*\n/).find((p) => p.startsWith("**What to do:**"));
  return para ? para.replace("**What to do:**", "").trim() : null;
}

/**
 * A callout for the first breaking finding (findings are sorted, worst
 * first), with its rule's "What to do" advice, or null when nothing breaks.
 */
function renderTopFinding(report: Report, explain: Explain): HTMLElement | null {
  const f = report.findings.find((x) => x.severity === "breaking" && !x.allowed);
  if (!f) return null;
  const box = el("aside", "top-finding");
  box.setAttribute("aria-label", "Most important finding");
  const head = el("p", "top-head");
  head.append(el("strong", undefined, "Fix first: "), breakable(f.subject), ` (${f.rule}): ${f.message}`);
  box.append(head);
  const doc = explain(f.rule);
  const advice = doc ? whatToDo(doc) : null;
  if (advice) box.append(inline(el("p", "top-advice"), `What to do: ${advice}`));
  else {
    // Not every rule has a "What to do" paragraph; point at the full text.
    const p = el("p", "top-advice", "Its rule explains what breaks: ");
    const a = el("a", undefined, `read ${f.rule}`);
    a.href = `${RULES}#${f.rule.toLowerCase()}`;
    a.target = "_blank";
    a.rel = "noopener";
    p.append(a, ".");
    box.append(p);
  }
  return box;
}

/**
 * Renders the small Markdown subset sorograft's rules.md uses (headings,
 * paragraphs, `-` lists, **bold**, `code`, [links](url)) as DOM nodes.
 * Text only: nothing is parsed as HTML.
 */
export function markdownLite(md: string): DocumentFragment {
  const frag = document.createDocumentFragment();
  for (const block of md.trim().split(/\n\s*\n/)) {
    const lines = block.split("\n");
    if (/^#{1,6} /.test(lines[0])) {
      frag.append(inline(el("h4"), lines[0].replace(/^#+ /, "")));
    } else if (lines.every((l) => /^\s*- /.test(l))) {
      const ul = el("ul");
      for (const l of lines) ul.append(inline(el("li"), l.replace(/^\s*- /, "")));
      frag.append(ul);
    } else if (!lines[0].startsWith("|")) {
      frag.append(inline(el("p"), lines.join(" ")));
    }
  }
  return frag;
}

function inline<T extends HTMLElement>(target: T, text: string): T {
  const re = /\*\*(.+?)\*\*|`([^`]+)`|\[([^\]]+)\]\(([^)\s]+)\)/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    target.append(text.slice(last, m.index));
    if (m[1] !== undefined) target.append(el("strong", undefined, m[1]));
    else if (m[2] !== undefined) target.append(el("code", undefined, m[2]));
    else {
      const href = m[4].startsWith("#") ? `${RULES}${m[4]}` : m[4];
      if (/^https:\/\//.test(href)) {
        const a = el("a", undefined, m[3]);
        a.href = href;
        a.target = "_blank";
        a.rel = "noopener";
        target.append(a);
      } else target.append(m[3]);
    }
    last = m.index! + m[0].length;
  }
  target.append(text.slice(last));
  return target;
}

/** A <code> for a subject like `VaultError::InsufficientBalance`, with
 * line-break opportunities after `::`, `.` and `(` so long names wrap
 * between identifiers rather than inside them. Text nodes only. */
function breakable(subject: string): HTMLElement {
  const code = el("code");
  for (const part of subject.split(/(?<=::|\.|\()/)) {
    code.append(document.createTextNode(part), el("wbr"));
  }
  return code;
}

/** What the result area says before both builds are loaded. */
export function renderEmptyState(target: HTMLElement): void {
  const box = el("div", "empty-state");
  box.append(
    el("p", undefined, "Load the deployed build and the new build above. The verdict and every finding will appear here."),
    el("p", undefined, "Or use the example vault buttons to see a report straight away."),
  );
  target.replaceChildren(box);
}

export function renderError(target: HTMLElement, message: string): void {
  target.replaceChildren(el("div", "verdict verdict-error", message));
}

const SECTIONS = [
  ["functions", "Functions"],
  ["structs", "Structs"],
  ["unions", "Enums with data"],
  ["enums", "Enums"],
  ["errors", "Errors"],
  ["events", "Events"],
] as const;

/**
 * A collapsible "Interfaces" section: every function, type, error and
 * event name in each build, side by side. Names only in one build are
 * marked removed (deployed side) or added (new side).
 */
export function renderInterfaces(builds: { old: Interface; new: Interface }): HTMLDetailsElement {
  const details = el("details", "interfaces");
  details.append(el("summary", undefined, "Interfaces"));
  const grid = el("div", "iface-grid");
  for (const side of ["old", "new"] as const) {
    const other = side === "old" ? builds.new : builds.old;
    const col = el("div", "iface-col");
    col.append(el("h3", undefined, side === "old" ? "Deployed build" : "New build"));
    for (const [key, title] of SECTIONS) {
      const names = Object.keys(builds[side][key]).sort();
      if (names.length === 0) continue;
      col.append(el("h4", undefined, `${title} (${names.length})`));
      const ul = el("ul");
      for (const name of names) {
        const li = el("li");
        li.append(el("code", undefined, name));
        if (!(name in other[key])) {
          li.className = side === "old" ? "only-old" : "only-new";
          li.append(el("span", "tag", side === "old" ? "removed" : "added"));
        }
        ul.append(li);
      }
      col.append(ul);
    }
    grid.append(col);
  }
  details.append(grid);
  return details;
}
