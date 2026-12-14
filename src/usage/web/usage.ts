import { DEFAULT_USAGE_TIMEZONE, dimensions, periodOrdinal, periodStart, type Bucket, type Dimension, type Interval,
  type WebUsageResult } from "../web-contract";

const labels: Record<Dimension, string> = {
  harness: "Harness", model: "Observed model", agentType: "Agent type", role: "Role",
  repo: "Repo", machine: "Machine", provider: "Provider", owner: "Ownership",
};
const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const form = get<HTMLFormElement>("filters");
const timezone = form.elements.namedItem("timezone") as HTMLInputElement;
timezone.defaultValue = DEFAULT_USAGE_TIMEZONE;
const chart = get<HTMLCanvasElement>("chart");
const selects = new Map<Dimension, HTMLSelectElement>();
const intervalGroup = get("interval");
const intervalInputs = Array.from(intervalGroup.querySelectorAll<HTMLInputElement>("input[name=interval]"));
const periodNames: Record<Interval, { adjective: string; column: string }> = {
  day: { adjective: "Daily", column: "Day" },
  week: { adjective: "Weekly", column: "Week of" },
  month: { adjective: "Monthly", column: "Month" },
};
const periodLabel = (start: string, interval: Interval) => interval === "month" ? start.slice(0, 7) : start;
const group = form.elements.namedItem("group") as HTMLSelectElement;
const previous = get<HTMLButtonElement>("previous");
const next = get<HTMLButtonElement>("next");
const number = new Intl.NumberFormat();
const compact = new Intl.NumberFormat(undefined, { notation: "compact" });
const token = (value: number | null) => value === null ? "—" : number.format(value);
const primary = (value: number | null, missing: number) => `${token(value)}${value !== null && missing ? "*" : ""}`;
const formatPair = (bucket: Bucket) =>
  `${primary(bucket.tokens.input, bucket.missingInput)} / ${primary(bucket.tokens.output, bucket.missingOutput)}`;
const displayValue = (value: string) => ({
  claude: "Claude Code", codex: "Codex", agy: "agy", unknown: "Unknown",
  openai: "OpenAI", google: "Google", anthropic: "Anthropic", "lm-studio": "LM Studio",
  lmstudio: "LM Studio", fugu: "Fugu",
}[value] ?? value);
const dimensionLabel = (dimension: Dimension, value: string, label = value) =>
  dimension === "harness" || dimension === "provider" || (value === "unknown" && label === value)
    ? displayValue(value) : label;

for (const field of dimensions) {
  const label = document.createElement("label");
  const select = document.createElement("select");
  select.name = field;
  select.append(new Option("All", ""));
  label.append(labels[field], select);
  get("dimensions").append(label);
  selects.set(field, select);
  group.append(new Option(labels[field], field, field === "model", field === "model"));
}
const zones = new Set([
  DEFAULT_USAGE_TIMEZONE, "UTC", Intl.DateTimeFormat().resolvedOptions().timeZone,
  ...Intl.supportedValuesOf("timeZone"),
]);
for (const zone of zones) get("timezones").append(new Option(zone));

function cellRow(cells: (string | string[])[], numericFrom = cells.length) {
  const row = document.createElement("tr");
  for (const [index, value] of cells.entries()) {
    const cell = row.insertCell();
    if (index >= numericFrom) cell.className = "number";
    const [main, ...rest] = Array.isArray(value) ? value : [value];
    cell.textContent = main ?? "";
    for (const text of rest) {
      const line = document.createElement("small");
      line.textContent = text;
      cell.append(line);
    }
  }
  return row;
}

function emptyRow(message: string, span: number) {
  const row = cellRow([message]);
  row.cells[0]!.colSpan = span;
  return row;
}

function drawPeriods({ periods, interval }: WebUsageResult, start: string | null, end: string | null) {
  const context = chart.getContext("2d");
  if (!context) return;
  const { clientWidth: width, clientHeight: height } = chart;
  if (!width) return;
  const scale = window.devicePixelRatio || 1;
  chart.width = width * scale;
  chart.height = height * scale;
  context.scale(scale, scale);
  context.font = "11px system-ui";
  const top = 12;
  const bottom = height - 26;
  const left = 46;
  const right = width - 10;
  // Date filters can start or end inside a week or month. Its bar still spans one slot.
  const firstDate = periodStart(start || periods[0]!.start, interval);
  const lastDate = periodStart(end || periods.at(-1)!.start, interval);
  const firstSlot = periodOrdinal(firstDate, interval);
  const slotWidth = (right - left) / (periodOrdinal(lastDate, interval) - firstSlot + 1);
  const peak = periods.reduce((max, { tokens }) => Math.max(max, (tokens.input ?? 0) + (tokens.output ?? 0)), 1);
  const y = (value: number) => bottom - value / peak * (bottom - top);

  context.textAlign = "right";
  for (const value of (peak === 1 ? [0, 1] : [0, peak / 2, peak])) {
    const height = y(value);
    context.fillStyle = "#49616d";
    context.fillText(compact.format(value), left - 7, height + 3);
    context.strokeStyle = "#d7e2e3";
    context.beginPath();
    context.moveTo(left, height);
    context.lineTo(right, height);
    context.stroke();
  }
  const barWidth = Math.max(1, Math.min(28, slotWidth * .78));
  for (const { start: period, tokens } of periods) {
    const x = left + (periodOrdinal(period, interval) - firstSlot + .5) * slotWidth - barWidth / 2;
    const input = tokens.input ?? 0;
    const output = tokens.output ?? 0;
    context.fillStyle = "#176b63";
    context.fillRect(x, y(input), barWidth, bottom - y(input));
    context.fillStyle = "#6653ad";
    context.fillRect(x, y(input + output), barWidth, y(input) - y(input + output));
    if (input === 0 && output === 0 && (tokens.input !== null || tokens.output !== null)) {
      context.fillRect(x, bottom - 1, barWidth, 2);
    }
  }
  context.fillStyle = "#49616d";
  if (lastDate === firstDate) {
    context.textAlign = "center";
    context.fillText(periodLabel(firstDate, interval), (left + right) / 2, height - 6);
  } else {
    context.textAlign = "left";
    context.fillText(periodLabel(firstDate, interval), left, height - 6);
    context.textAlign = "right";
    context.fillText(periodLabel(lastDate, interval), right, height - 6);
  }
}

let shown: { data: WebUsageResult; params: URLSearchParams } | undefined;
function draw() {
  if (shown && !chart.hidden) drawPeriods(shown.data, shown.params.get("start"), shown.params.get("end"));
}
new ResizeObserver(draw).observe(chart);

function render(data: WebUsageResult, params: URLSearchParams) {
  for (const [field, select] of selects) {
    const selected = params.get(field) ?? "";
    select.replaceChildren(new Option("All", ""), ...(data.options[field] ?? []).map(({ value, label }) =>
      new Option(dimensionLabel(field, value, label), value)));
    if (selected && !Array.from(select.options).some(option => option.value === selected)) {
      select.append(new Option("Previously selected value", selected));
    }
    select.value = selected;
  }
  timezone.value = data.timezone;
  const { dated, undated } = data.totals;
  get("input").textContent = primary(dated.tokens.input, dated.missingInput);
  get("output").textContent = primary(dated.tokens.output, dated.missingOutput);
  get("undated").textContent = formatPair(undated);
  get("undated-count").textContent = `${number.format(undated.events)} events · input / output · outside calendar filters`;
  const included = ({ tokens }: typeof dated) =>
    `${token(tokens.cacheRead)} cache read, ${token(tokens.cacheWrite)} cache write, ${token(tokens.reasoning)} reasoning`;
  get("included").textContent = `Cache and reasoning breakdowns · Dated: ${included(dated)} · Unknown date: ${included(undated)}. ` +
    "Primary totals include these counters where the harness reported them together. — means missing. * marks a partial total.";
  get("timezone-label").textContent = data.timezone;
  const { interval } = data;
  const { adjective, column } = periodNames[interval];
  for (const input of intervalInputs) input.checked = input.value === interval;
  get("period-heading").textContent = `${adjective} tokens`;
  chart.setAttribute("aria-label", `${adjective} input and output token chart`);
  get("period-summary").textContent = `${adjective} values`;
  get("period-region").setAttribute("aria-label", `${adjective} values`);
  get("period-label").textContent = column;
  chart.hidden = !data.periods.some(({ tokens }) => tokens.input !== null || tokens.output !== null);
  get("period-data").hidden = !data.periods.length;
  const partial = interval !== "day" && (params.get("start") || params.get("end"))
    ? " The first and last periods count only days inside the date filters." : "";
  get("chart-note").textContent = chart.hidden
    ? dated.events ? "No dated input or output counters for these events." : "No dated events match."
    : `Use ${adjective.toLowerCase()} values for exact counts.${interval === "week" ? " Weeks start on Monday." : ""}${partial}`;
  get("periods").replaceChildren(...data.periods.map(({ start, tokens, missingInput, missingOutput }) =>
    cellRow([periodLabel(start, interval), primary(tokens.input, missingInput), primary(tokens.output, missingOutput)], 1)));
  const absent = data.sources.filter(source => !source.freshness);
  const notice = get("missing-sources");
  notice.hidden = !absent.length;
  notice.textContent = absent.length ? `Not included: ${absent.map(source => `${source.name} (${source.status === "no-scan"
    ? "no committed scan; run ib usage scan" : "no cached snapshot; run ib usage sync on that install, then here"})`).join("; ")}.` : "";
  const dimension = (params.get("group") || "model") as Dimension;
  get("breakdown-label").textContent = labels[dimension];
  get("breakdown").replaceChildren(...(data.breakdown.length ? data.breakdown.map(row => cellRow([
    dimensionLabel(dimension, row.value, row.label), formatPair(row.dated), formatPair(row.undated),
  ], 1)) : [emptyRow("No matching events.", 3)]));
  get("session-count").textContent = `${number.format(data.sessionCount)} matching`;
  get("sessions").replaceChildren(...(data.sessions.length ? data.sessions.map(row => cellRow([
    [row.sessionId, row.machine],
    row.repo,
    [displayValue(row.harness), row.models.map(value => dimensionLabel("model", value)).join(", "), row.providers.map(displayValue).join(", ")],
    [row.owners.join(", "), row.roles.map(value => dimensionLabel("role", value)).join(", "),
      row.agentTypes.map(value => dimensionLabel("agentType", value)).join(", ")],
    row.lastDay ?? "—", formatPair(row.dated), formatPair(row.undated),
  ], 5)) : [emptyRow("No matching sessions.", 7)]));
  get("page").textContent = `Page ${number.format(data.page)} of ${number.format(data.pages)}`;
  previous.disabled = data.page <= 1;
  next.disabled = data.page >= data.pages;

  const missing = dated.missing + undated.missing;
  const events = dated.events + undated.events;
  get("matched-coverage").textContent =
    `${number.format(events - missing)} of ${number.format(events)} matching events have counters · ` +
    `${number.format(dated.missingInput + undated.missingInput)} missing input · ` +
    `${number.format(dated.missingOutput + undated.missingOutput)} missing output · ` +
    `${number.format(undated.events)} unknown-date events · ${number.format(data.sessionsWithoutEvents)} sessions without events`;
  const time = new Intl.DateTimeFormat(undefined, { timeZone: data.timezone, dateStyle: "medium", timeStyle: "short" });
  get("sources").replaceChildren(...data.sources.map(source => {
    const panel = document.createElement("div");
    panel.className = "source";
    const name = document.createElement("strong");
    name.textContent = source.name;
    const freshness = document.createElement("p");
    if (source.freshness) {
      const { scanCompletedAt, fetchedAt } = source.freshness;
      freshness.textContent = `Scan ${time.format(new Date(scanCompletedAt))}` +
        (fetchedAt ? ` · Snapshot fetched ${time.format(new Date(fetchedAt))}` : "");
    } else {
      freshness.textContent = source.status === "no-scan"
        ? "No committed scan. Run ib usage scan to collect history."
        : "No cached snapshot. Run ib usage sync on that install to publish one, then run it here to fetch it.";
    }
    panel.append(name, freshness);
    if (source.coverage.length) {
      const details = document.createElement("details");
      const summary = document.createElement("summary");
      summary.textContent = "Indexed coverage by harness";
      details.append(summary);
      for (const row of source.coverage) {
        const line = document.createElement("p");
        line.textContent = `${displayValue(row.harness)} · ${number.format(row.metered_sessions)}/${number.format(row.sessions)} metered sessions · ` +
          `${number.format(row.sessions_missing_counters)} sessions with missing counters · ` +
          `${number.format(row.available_files)} available, ${number.format(row.retained_files)} retained, ${number.format(row.unreadable_files)} unreadable files`;
        details.append(line);
      }
      panel.append(details);
    }
    return panel;
  }));
  get("results").hidden = false;
  shown = { data, params };
  draw();
}

let pending: AbortController | undefined;
async function load(params: URLSearchParams) {
  pending?.abort();
  const controller = new AbortController();
  pending = controller;
  const status = get("status");
  status.className = "";
  status.textContent = "Loading usage…";
  try {
    const response = await fetch(`/api/usage?${params}`, {
      signal: controller.signal,
      headers: { Authorization: `Bearer ${location.hash.slice(1)}` },
    });
    const result = await response.json();
    if (controller.signal.aborted) return;
    if (!response.ok) throw new Error(result.error);
    render(result, params);
    status.textContent = "";
  } catch (error) {
    if (controller.signal.aborted) return;
    status.className = "error";
    status.textContent = error instanceof Error ? error.message : "Could not load usage.";
    get("results").hidden = true;
  }
}

function apply() {
  const params = new URLSearchParams();
  new FormData(form).forEach((value, key) => { if (value) params.set(key, String(value)); });
  void load(params);
}

function movePage(delta: number) {
  if (!shown) return;
  const params = new URLSearchParams(shown.params);
  params.set("page", String(shown.data.page + delta));
  void load(params);
}

form.addEventListener("submit", event => { event.preventDefault(); apply(); });
// The reset event fires before the browser restores the form defaults.
form.addEventListener("reset", () => setTimeout(apply, 0));
// Switching the interval keeps the applied filters, like paging does.
intervalGroup.addEventListener("change", () => {
  const params = new URLSearchParams(shown?.params);
  params.set("interval", intervalInputs.find(input => input.checked)?.value ?? "day");
  void load(params);
});
previous.addEventListener("click", () => movePage(-1));
next.addEventListener("click", () => movePage(1));
apply();
