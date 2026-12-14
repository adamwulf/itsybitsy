import { bucketSize, DEFAULT_USAGE_TIMEZONE, dimensions, periodOrdinal, periodStart, units, type Bucket, type Dimension,
  type Interval, type Unit, type WebUsageResult } from "../web-contract";

const labels: Record<Dimension, string> = {
  harness: "Harness", model: "Observed model", agentType: "Agent type", role: "Role",
  repo: "Repo", machine: "Machine", provider: "Provider", owner: "Ownership",
};
const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const form = get<HTMLFormElement>("filters");
const timezone = form.elements.namedItem("timezone") as HTMLInputElement;
timezone.defaultValue = DEFAULT_USAGE_TIMEZONE;
const chart = get<HTMLCanvasElement>("chart");
// One dropdown of checkboxes per dimension. Nothing checked means all values.
const filters = new Map<Dimension, { menu: HTMLDetailsElement; summary: HTMLElement; list: HTMLElement }>();
const chartScroll = get("chart-scroll");
const splitSelect = form.elements.namedItem("split") as HTMLSelectElement;
const intervalGroup = get("interval");
const intervalInputs = Array.from(intervalGroup.querySelectorAll<HTMLInputElement>("input[name=interval]"));
const periodNames: Record<Interval, { adjective: string; column: string }> = {
  day: { adjective: "Daily", column: "Day" },
  week: { adjective: "Weekly", column: "Week of" },
  month: { adjective: "Monthly", column: "Month" },
  total: { adjective: "Total", column: "Period" },
};
const periodLabel = (start: string, interval: Interval) =>
  interval === "total" ? "All matching dates" : interval === "month" ? start.slice(0, 7) : start;
// Categorical slots in their validated order. Gray is for the combined "Other".
const seriesColors = ["#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac", "#008a17", "#6a4ce2", "#ec4647"];
const otherColor = "#8a9aa1";
const inputColor = "#176b63";
const outputColor = "#6653ad";
// Each value keeps its color while filters change, as long as it stays charted.
const colorSlots = new Map<Dimension, Map<string, number>>();
function seriesPalette({ split }: WebUsageResult): string[] {
  if (!split) return [];
  if (!colorSlots.has(split.dimension)) colorSlots.set(split.dimension, new Map());
  const slots = colorSlots.get(split.dimension)!;
  const used = new Set<number>();
  const kept = split.series.map(({ value }) => {
    const slot = value === null ? undefined : slots.get(value);
    if (slot === undefined || used.has(slot)) return undefined;
    used.add(slot);
    return slot;
  });
  return split.series.map(({ value }, index) => {
    if (value === null) return otherColor;
    let slot = kept[index];
    if (slot === undefined) {
      slot = 0;
      while (used.has(slot)) slot++;
      used.add(slot);
      slots.set(value, slot);
    }
    return seriesColors[slot]!;
  });
}
const seriesName = ({ split }: WebUsageResult, index: number) => {
  const { value, label } = split!.series[index]!;
  return value === null ? label : dimensionLabel(split!.dimension, value, label);
};
const group = form.elements.namedItem("group") as HTMLSelectElement;
const previous = get<HTMLButtonElement>("previous");
const next = get<HTMLButtonElement>("next");
const number = new Intl.NumberFormat();
const compact = new Intl.NumberFormat(undefined, { notation: "compact" });
const cents = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD" });
const fraction = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", maximumSignificantDigits: 3 });
const compactDollars = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", notation: "compact" });
const token = (value: number | null) => value === null ? "—" : number.format(value);
// Amounts under a dime keep three significant digits, so a cheap day is not "$0.00".
const dollars = (value: number | null) =>
  value === null ? "—" : value === 0 || value >= .1 ? cents.format(value) : fraction.format(value);
const amountText = (value: number | null, unit: Unit) => unit === "usd" ? dollars(value) : token(value);
type Side = "input" | "output";
const amount = (bucket: Bucket, side: Side, unit: Unit) => (unit === "usd" ? bucket.cost : bucket.tokens)[side];
// A dollar total is also partial when some of its events have no list price.
const partial = (bucket: Bucket, side: Side, unit: Unit) =>
  (side === "input" ? bucket.missingInput : bucket.missingOutput) > 0 || (unit === "usd" && bucket.unpriced > 0);
const primary = (bucket: Bucket, side: Side, unit: Unit) => {
  const value = amount(bucket, side, unit);
  return `${amountText(value, unit)}${value !== null && partial(bucket, side, unit) ? "*" : ""}`;
};
const formatPair = (bucket: Bucket, unit: Unit) => `${primary(bucket, "input", unit)} / ${primary(bucket, "output", unit)}`;
const unitWords: Record<Unit, { noun: string; pairs: string; legend: [string, string] }> = {
  tokens: { noun: "tokens", pairs: "Token pairs show input / output.", legend: ["Input", "Output"] },
  usd: {
    noun: "cost", pairs: "Cost pairs show input / output in US dollars at list prices.",
    legend: ["Input cost (incl. cache)", "Output cost"],
  },
};
const displayValue = (value: string) => ({
  claude: "Claude Code", codex: "Codex", agy: "agy", unknown: "Unknown",
  openai: "OpenAI", google: "Google", anthropic: "Anthropic", "lm-studio": "LM Studio",
  lmstudio: "LM Studio", fugu: "Fugu",
}[value] ?? value);
const dimensionLabel = (dimension: Dimension, value: string, label = value) =>
  dimension === "harness" || dimension === "provider" || (value === "unknown" && label === value)
    ? displayValue(value) : label;

for (const field of dimensions) {
  const wrapper = document.createElement("div");
  wrapper.className = "filter";
  const title = document.createElement("span");
  title.textContent = labels[field];
  const menu = document.createElement("details");
  menu.name = "filter";
  const summary = document.createElement("summary");
  summary.textContent = "All";
  const list = document.createElement("div");
  list.className = "choices";
  list.setAttribute("role", "group");
  list.setAttribute("aria-label", labels[field]);
  list.addEventListener("change", () => summarize(field));
  menu.append(summary, list);
  wrapper.append(title, menu);
  get("dimensions").append(wrapper);
  filters.set(field, { menu, summary, list });
  group.append(new Option(labels[field], field, field === "model", field === "model"));
  splitSelect.append(new Option(labels[field], field));
}
function summarize(field: Dimension) {
  const { summary, list } = filters.get(field)!;
  const checked = list.querySelectorAll<HTMLInputElement>("input:checked");
  summary.textContent = !checked.length ? "All"
    : checked.length === 1 ? checked[0]!.parentElement!.textContent : `${checked.length} selected`;
}
document.addEventListener("click", ({ target }) => {
  for (const { menu } of filters.values()) if (!menu.contains(target as Node)) menu.open = false;
});
document.addEventListener("keydown", ({ key }) => {
  if (key === "Escape") for (const { menu } of filters.values()) menu.open = false;
});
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

// Hover targets of the bars as last drawn, in canvas CSS pixels.
let targets: { from: number; to: number; text: string }[] = [];
const minBar = 7;
const barGap = 2;

function drawPeriods(data: WebUsageResult, start: string | null, end: string | null) {
  const { periods, interval, split, unit } = data;
  const context = chart.getContext("2d");
  if (!context) return;
  const available = chartScroll.clientWidth;
  if (!available) return;
  const top = 12;
  const left = 46;
  const count = split?.series.length ?? 1;
  // Date filters can start or end inside a week or month. Its bar still spans one slot.
  const firstDate = periodStart(start || periods[0]!.start, interval);
  const lastDate = periodStart(end || periods.at(-1)!.start, interval);
  const firstSlot = periodOrdinal(firstDate, interval);
  const slots = periodOrdinal(lastDate, interval) - firstSlot + 1;
  const scale = window.devicePixelRatio || 1;
  // A split chart scrolls instead of shrinking its bars below a visible width,
  // up to the largest canvas that browsers reliably draw.
  const needed = split ? left + 10 + slots * (count * (minBar + barGap) + 6) : 0;
  const width = Math.max(available, Math.min(needed, Math.floor(16_000 / scale)));
  chart.style.width = width > available ? `${width}px` : "";
  const height = chart.clientHeight;
  chart.width = width * scale;
  chart.height = height * scale;
  context.scale(scale, scale);
  context.font = "11px system-ui";
  const bottom = height - 26;
  const right = width - 10;
  const slotWidth = (right - left) / slots;
  const parts = (period: (typeof periods)[number]) => split ? period.parts! : [period];
  // The smallest scale is one token or one cent.
  const floor = unit === "usd" ? .01 : 1;
  const peak = periods.reduce((max, period) => parts(period).reduce((most, bucket) =>
    Math.max(most, bucket ? bucketSize(bucket, unit) : 0), max), floor);
  const y = (value: number) => bottom - value / peak * (bottom - top);

  context.textAlign = "right";
  for (const value of (peak === floor ? [0, floor] : [0, peak / 2, peak])) {
    const height = y(value);
    context.fillStyle = "#49616d";
    context.fillText((unit === "usd" ? compactDollars : compact).format(value), left - 7, height + 3);
    context.strokeStyle = "#d7e2e3";
    context.beginPath();
    context.moveTo(left, height);
    context.lineTo(right, height);
    context.stroke();
  }
  const gap = split ? barGap : 0;
  const barWidth = Math.max(1, Math.min(slots === 1 && split ? 64 : 28, (slotWidth * .82 - gap * (count - 1)) / count));
  const groupWidth = count * barWidth + (count - 1) * gap;
  const colors = seriesPalette(data);
  targets = [];
  for (const period of periods) {
    const center = left + (periodOrdinal(period.start, interval) - firstSlot + .5) * slotWidth;
    for (const [index, bucket] of parts(period).entries()) {
      if (!bucket) continue;
      const x = center - groupWidth / 2 + index * (barWidth + gap);
      const input = amount(bucket, "input", unit) ?? 0;
      const output = amount(bucket, "output", unit) ?? 0;
      // A split bar takes its series color, with a lighter shade for output.
      context.fillStyle = colors[index] ?? inputColor;
      context.fillRect(x, y(input), barWidth, bottom - y(input));
      context.fillStyle = colors[index] ?? outputColor;
      context.globalAlpha = split ? .45 : 1;
      context.fillRect(x, y(input + output), barWidth, y(input) - y(input + output));
      context.globalAlpha = 1;
      if (input === 0 && output === 0 && (amount(bucket, "input", unit) !== null || amount(bucket, "output", unit) !== null)) {
        context.fillRect(x, bottom - 1, barWidth, 2);
      }
      // A cost tooltip also names the token counts behind it.
      const line = (side: Side) => `${side === "input" ? "Input" : "Output"} ${primary(bucket, side, unit)}` +
        (unit === "usd" ? ` · ${primary(bucket, side, "tokens")} tokens` : "");
      targets.push({ from: x - gap / 2, to: x + barWidth + gap / 2,
        text: `${periodLabel(period.start, interval)}${split ? ` · ${seriesName(data, index)}` : ""}\n` +
          `${line("input")}\n${line("output")}` });
    }
  }
  context.fillStyle = "#49616d";
  context.textAlign = "center";
  // A scrolled chart can hide both ends, so it labels periods along its width.
  if (width > available) {
    const step = Math.ceil(80 / slotWidth);
    for (const [index, period] of periods.entries()) {
      if (index % step) continue;
      const center = left + (periodOrdinal(period.start, interval) - firstSlot + .5) * slotWidth;
      context.fillText(periodLabel(period.start, interval), Math.min(center, right - 32), height - 6);
    }
  } else if (lastDate === firstDate) {
    context.fillText(periodLabel(firstDate, interval), (left + right) / 2, height - 6);
  } else {
    context.textAlign = "left";
    context.fillText(periodLabel(firstDate, interval), left, height - 6);
    context.textAlign = "right";
    context.fillText(periodLabel(lastDate, interval), right, height - 6);
  }
}

chart.addEventListener("pointermove", ({ offsetX }) => {
  chart.title = targets.find(({ from, to }) => offsetX >= from && offsetX <= to)?.text ?? "";
});

function drawLegend(data: WebUsageResult) {
  const entry = (text: string, color: string) => {
    const span = document.createElement("span");
    span.style.setProperty("--swatch", color);
    span.textContent = text;
    return span;
  };
  const colors = seriesPalette(data);
  if (!data.split) {
    const [input, output] = unitWords[data.unit].legend;
    get("legend").replaceChildren(entry(input, inputColor), entry(output, outputColor));
    return;
  }
  const shade = document.createElement("small");
  shade.textContent = "Solid is input, light is output.";
  get("legend").replaceChildren(...colors.map((color, index) => entry(seriesName(data, index), color)), shade);
}

let shown: { data: WebUsageResult; params: URLSearchParams } | undefined;
function draw() {
  if (shown && !chartScroll.hidden) drawPeriods(shown.data, shown.params.get("start"), shown.params.get("end"));
}
new ResizeObserver(draw).observe(chartScroll);

function render(data: WebUsageResult, params: URLSearchParams) {
  for (const [field, { list }] of filters) {
    const selected = new Set(params.getAll(field));
    const choices = (data.options[field] ?? []).map(({ value, label }) =>
      ({ value, text: dimensionLabel(field, value, label) }));
    for (const value of selected) {
      if (!choices.some(choice => choice.value === value)) choices.push({ value, text: "Previously selected value" });
    }
    list.replaceChildren(...choices.map(({ value, text }) => {
      const label = document.createElement("label");
      const box = document.createElement("input");
      box.type = "checkbox";
      box.name = field;
      box.value = value;
      box.checked = selected.has(value);
      label.append(box, text);
      return label;
    }));
    summarize(field);
  }
  timezone.value = data.timezone;
  const { unit } = data;
  showUnit(unit);
  const usd = unit === "usd";
  const { noun } = unitWords[unit];
  const { dated, undated } = data.totals;
  get("summary").setAttribute("aria-label", usd ? "Cost totals" : "Token totals");
  get("input-heading").textContent = `Dated input ${noun}`;
  get("output-heading").textContent = `Dated output ${noun}`;
  get("input").textContent = primary(dated, "input", unit);
  get("output").textContent = primary(dated, "output", unit);
  const datedInput = amount(dated, "input", unit);
  const datedOutput = amount(dated, "output", unit);
  const datedTotal = datedInput === null && datedOutput === null ? null : (datedInput ?? 0) + (datedOutput ?? 0);
  get("dated-total").textContent = `Input + output: ${amountText(datedTotal, unit)}` +
    (datedTotal !== null && (partial(dated, "input", unit) || partial(dated, "output", unit)) ? "*" : "");
  get("undated").textContent = formatPair(undated, unit);
  get("undated-count").textContent = `${number.format(undated.events)} events · input / output · outside calendar filters`;
  const included = ({ tokens }: typeof dated) =>
    `${token(tokens.cacheRead)} cache read, ${token(tokens.cacheWrite)} cache write, ${token(tokens.reasoning)} reasoning`;
  const cacheCosts = ({ cost }: typeof dated) => `${dollars(cost.cacheRead)} cache read, ${dollars(cost.cacheWrite)} cache write`;
  get("included").textContent = usd
    ? `Cache costs · Dated: ${cacheCosts(dated)} · Unknown date: ${cacheCosts(undated)}. ` +
      `Input cost includes cache reads and writes; reasoning is billed as output. List prices checked ${data.pricing.asOf}; ` +
      "cache writes use the 5-minute rate. — means missing. * marks a partial total: missing counters or models without a list price."
    : `Cache and reasoning breakdowns · Dated: ${included(dated)} · Unknown date: ${included(undated)}. ` +
      "Primary totals include these counters where the harness reported them together. — means missing. * marks a partial total.";
  const unpriced = data.pricing.unpriced;
  const unpricedNotice = get("unpriced");
  unpricedNotice.hidden = !usd || !unpriced.length;
  const named = unpriced.slice(0, 8).map(({ model, events }) =>
    `${dimensionLabel("model", model)} (${number.format(events)} ${events === 1 ? "event" : "events"})`);
  unpricedNotice.textContent = usd && unpriced.length
    ? `No list price for ${named.join(", ")}${unpriced.length > named.length ? ` and ${unpriced.length - named.length} more` : ""}. ` +
      "Their usage is left out of dollar totals."
    : "";
  get("timezone-label").textContent = data.timezone;
  const { interval } = data;
  const { adjective, column } = periodNames[interval];
  for (const input of intervalInputs) input.checked = input.value === interval;
  get("period-heading").textContent = usd ? `${adjective} cost (USD)` : `${adjective} tokens`;
  chart.setAttribute("aria-label", `${adjective} input and output ${usd ? "cost" : "token"} chart`);
  get("period-summary").textContent = `${adjective} values`;
  get("period-region").setAttribute("aria-label", `${adjective} values`);
  get("period-label").textContent = column;
  get("period-input").textContent = `Input ${noun}`;
  get("period-output").textContent = `Output ${noun}`;
  const charted = data.periods.some(period =>
    amount(period, "input", unit) !== null || amount(period, "output", unit) !== null);
  chartScroll.hidden = get("legend").hidden = !charted;
  splitSelect.value = data.split?.dimension ?? "";
  get("series-label").hidden = !data.split;
  get("series-label").textContent = data.split ? labels[data.split.dimension] : "";
  drawLegend(data);
  get("period-data").hidden = !data.periods.length;
  const clipped = (interval === "week" || interval === "month") && (params.get("start") || params.get("end"))
    ? " The first and last periods count only days inside the date filters." : "";
  get("chart-note").textContent = !charted
    ? !dated.events ? "No dated events match."
      : usd ? "No dated events have counters and a list price." : "No dated input or output counters for these events."
    : `Use ${adjective.toLowerCase()} values for exact ${usd ? "amounts" : "counts"}.` +
      `${interval === "week" ? " Weeks start on Monday." : ""}${clipped}`;
  const valueRow = (names: string[], bucket: Bucket) =>
    cellRow([...names, primary(bucket, "input", unit), primary(bucket, "output", unit)], names.length);
  get("periods").replaceChildren(...data.periods.flatMap(period => {
    const name = periodLabel(period.start, interval);
    if (!data.split) return [valueRow([name], period)];
    return period.parts!.flatMap((part, index) => part ? [valueRow([name, seriesName(data, index)], part)] : []);
  }));
  const absent = data.sources.filter(source => !source.freshness);
  const notice = get("missing-sources");
  notice.hidden = !absent.length;
  notice.textContent = absent.length ? `Not included: ${absent.map(source => `${source.name} (${source.status === "no-scan"
    ? "no committed scan; run ib usage scan" : "no cached snapshot; run ib usage sync on that install, then here"})`).join("; ")}.` : "";
  const dimension = (params.get("group") || "model") as Dimension;
  group.value = dimension;
  get("breakdown-note").textContent = unitWords[unit].pairs;
  get("breakdown").replaceChildren(...(data.breakdown.length ? data.breakdown.map(row => cellRow([
    dimensionLabel(dimension, row.value, row.label), formatPair(row.dated, unit), formatPair(row.undated, unit),
  ], 1)) : [emptyRow("No matching events.", 3)]));
  get("sessions-dated").textContent = `Dated input / output ${noun}`;
  get("sessions-undated").textContent = `Unknown-date input / output ${noun}`;
  get("session-count").textContent = `${number.format(data.sessionCount)} matching`;
  get("sessions").replaceChildren(...(data.sessions.length ? data.sessions.map(row => cellRow([
    [row.sessionId, row.machine],
    row.repo,
    [displayValue(row.harness), row.models.map(value => dimensionLabel("model", value)).join(", "), row.providers.map(displayValue).join(", ")],
    [row.owners.join(", "), row.roles.map(value => dimensionLabel("role", value)).join(", "),
      row.agentTypes.map(value => dimensionLabel("agentType", value)).join(", ")],
    row.lastDay ?? "—", formatPair(row.dated, unit), formatPair(row.undated, unit),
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
  // A scrolling chart opens on the latest period.
  chartScroll.scrollLeft = chartScroll.scrollWidth;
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

// The unit is outside the filter form, so Reset keeps it. `ib usage web --unit`
// and a reload open the page in the unit named by the address.
const unitGroup = get("unit");
const unitInputs = Array.from(unitGroup.querySelectorAll<HTMLInputElement>("input[name=unit]"));
const requested = new URLSearchParams(location.search).get("unit") as Unit;
let unit: Unit = units.includes(requested) ? requested : "tokens";
function showUnit(next: Unit) {
  unit = next;
  for (const input of unitInputs) input.checked = input.value === next;
  const url = new URL(location.href);
  if (next === "tokens") url.searchParams.delete("unit");
  else url.searchParams.set("unit", next);
  // The fragment keeps the access token.
  if (url.href !== location.href) history.replaceState(null, "", url);
}
const withUnit = (params: URLSearchParams) => {
  if (unit === "tokens") params.delete("unit");
  else params.set("unit", unit);
  return params;
};

function apply() {
  const params = new URLSearchParams();
  new FormData(form).forEach((value, key) => { if (value) params.append(key, String(value)); });
  void load(withUnit(params));
}

// Switching the unit keeps the applied filters, like paging does.
function switchUnit(next: Unit) {
  showUnit(next);
  if (shown) void load(withUnit(new URLSearchParams(shown.params)));
  else apply();
}
unitGroup.addEventListener("change", () => switchUnit(unitInputs.find(input => input.checked)?.value as Unit ?? "tokens"));
document.addEventListener("keydown", event => {
  if (event.key.toLowerCase() !== "u" || event.metaKey || event.ctrlKey || event.altKey || event.repeat) return;
  const target = event.target as HTMLElement;
  const typing = target instanceof HTMLSelectElement || target instanceof HTMLTextAreaElement || target.isContentEditable ||
    (target instanceof HTMLInputElement && target.type !== "radio" && target.type !== "checkbox");
  if (typing) return;
  event.preventDefault();
  switchUnit(unit === "usd" ? "tokens" : "usd");
});
showUnit(unit);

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
// The chart split and table breakdown apply at once, keeping the applied filters.
for (const select of [splitSelect, group]) select.addEventListener("change", () => {
  const params = new URLSearchParams(shown?.params);
  if (select.value) params.set(select.name, select.value);
  else params.delete(select.name);
  void load(params);
});
previous.addEventListener("click", () => movePage(-1));
next.addEventListener("click", () => movePage(1));
apply();
