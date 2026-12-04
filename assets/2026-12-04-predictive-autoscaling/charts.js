// Interactive charts for 2026-12-04-predictive-autoscaling.
// Data comes from data.json, written by blog_figures.py (same model and seed as the post).
import * as Plot from "https://cdn.jsdelivr.net/npm/@observablehq/plot@0.6.19/+esm";

// One job per color, the same in every chart (gray context + one accent, per
// Datawrapper/FT practice; accent and warning colors from the Okabe-Ito palette):
//   gray      = demand: what actually happened (traffic, pods needed); context
//   green     = our response: what we run or predict (pods running, forecast);
//               its excess is shaded in a tint of the same green
//   vermillion= a shortfall, the one outcome that hurts users; only appears with a label
//   light gray= fine / no action needed
// Validated: gray vs green ΔE 9.4 (deutan) / 15.9 (normal); vermillion clears both.
const C = {
  series1: "#6b6b6b", // gray: demand
  series2: "#009E73", // Okabe-Ito bluish green: our response
  neutral: "#9c9c9c",
  critical: "#D55E00", // Okabe-Ito vermillion: shortfall
  text: "#191919",
  text2: "#666666",
  grid: "#e5e5e5",
};

const css = `
.viz { margin: 1.5rem 0 2rem; font-variant-numeric: tabular-nums; }
.viz-title { font-weight: 600; color: ${C.text}; margin: 0; font-size: 1rem; line-height: 1.4; }
.viz-sub { color: ${C.text2}; margin: 0.15rem 0 0.6rem; font-size: 0.875rem; }
.viz-controls { display: flex; flex-wrap: wrap; gap: 0.5rem 1.5rem; margin: 0.25rem 0 0.5rem; font-size: 0.875rem; color: ${C.text}; }
.viz-controls label { display: flex; align-items: center; gap: 0.5rem; }
.viz-controls input[type=range] { width: 10rem; accent-color: ${C.series2}; }
.viz-controls output { min-width: 3.5rem; font-weight: 600; }
.viz-legend { display: flex; flex-wrap: wrap; gap: 0.25rem 1rem; font-size: 0.8125rem; color: ${C.text2}; margin-bottom: 0.25rem; }
.viz-legend span { display: inline-flex; align-items: center; gap: 0.4rem; }
.viz-legend i { display: inline-block; width: 14px; height: 3px; border-radius: 2px; }
.viz-legend i.swatch { height: 10px; width: 10px; }
.viz-plot svg { overflow: visible; }
`;
document.head.append(Object.assign(document.createElement("style"), { textContent: css }));

const data = await fetch(new URL("data.json", import.meta.url)).then((r) => r.json());
const { observed, reqs_per_pod, min_pods, hpa_max_pods, phases } = data;

// ---- helpers ---------------------------------------------------------------
const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const pad = (n) => String(n).padStart(2, "0");
const clock = (minute) => `${pad(Math.floor((minute % 1440) / 60))}:${pad(minute % 60)}`;
const stamp = (minute) => `${DAYS[Math.floor(minute / 1440) % 7]} ${clock(minute)}`;
const num = (v) => Math.round(v).toLocaleString("en-US");
const pct = (v, digits = 0) => `${(v * 100).toFixed(digits)}%`;

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

function legend(items) {
  return el("div", { className: "viz-legend" },
    ...items.map(({ label, color, swatch }) =>
      el("span", {}, el("i", { className: swatch ? "swatch" : "", style: `background:${color}` }), label)));
}

function slider({ label, min, max, step, value, format = String }) {
  const input = el("input", { type: "range", min, max, step, value });
  const out = el("output", {}, format(+value));
  input.addEventListener("input", () => (out.value = format(+input.value)));
  return { node: el("label", {}, label, input, out), input };
}

// Re-render a plot on width changes and on demand, at most once per frame.
function mountPlot(container, render) {
  let width = 0, queued = false;
  const draw = () => {
    queued = false;
    width = container.clientWidth;
    container.replaceChildren(render(width));
  };
  const schedule = () => { if (!queued) { queued = true; requestAnimationFrame(draw); } };
  new ResizeObserver(() => { if (container.clientWidth !== width) schedule(); }).observe(container);
  draw();
  return schedule;
}

const style = { fontFamily: "inherit", fontSize: "12px", color: C.text, background: "transparent", overflow: "visible" };
const weekX = {
  domain: [0, 7 * 1440],
  ticks: Array.from({ length: 8 }, (_, i) => i * 1440),
  tickFormat: (m) => DAYS[m / 1440] ?? "",
  label: null,
  tickSize: 0,
};
const yAxis = (label, extra = {}) => ({ grid: true, label, labelAnchor: "top", labelArrow: "none", tickSize: 0, ...extra });

// ---- base series -----------------------------------------------------------
const week = observed.map((rpm, minute) => ({
  minute,
  rpm,
  need: Math.max(Math.ceil(rpm / reqs_per_pod), min_pods),
}));

// ---- 1. A week of traffic --------------------------------------------------
{
  const root = document.getElementById("viz-traffic");
  if (root) {
    const plot = el("div", { className: "viz-plot" });
    root.append(
      el("p", { className: "viz-title" }, "A simulated week of HTTP traffic"),
      el("p", { className: "viz-sub" }, "Requests per minute. Hover to read a value."),
      plot,
    );
    mountPlot(plot, (width) => Plot.plot({
      width, height: 260, marginLeft: 44, marginTop: 24, style,
      x: weekX,
      y: yAxis("requests / min", { tickFormat: "s", zero: true }),
      marks: [
        Plot.lineY(week, { x: "minute", y: "rpm", stroke: C.series1, strokeWidth: 1.25 }),
        Plot.ruleX(week, Plot.pointerX({ x: "minute", stroke: C.text2, strokeOpacity: 0.35 })),
        Plot.dot(week, Plot.pointerX({ x: "minute", y: "rpm", r: 4, fill: C.series1, stroke: "white", strokeWidth: 2 })),
        Plot.tip(week, Plot.pointerX({ x: "minute", y: "rpm", title: (d) => `${stamp(d.minute)}\n${num(d.rpm)} requests/min` })),
      ],
    }));
  }
}

// ---- 2. A static minReplicas floor and its waste ---------------------------
{
  const root = document.getElementById("viz-waste");
  if (root) {
    const title = el("p", { className: "viz-title" });
    const sub = el("p", { className: "viz-sub" });
    const floor = slider({ label: "minReplicas", min: 0, max: 250, step: 5, value: 125 });
    const plot = el("div", { className: "viz-plot" });
    root.append(
      title, sub,
      el("div", { className: "viz-controls" }, floor.node),
      legend([
        { label: "pods needed", color: C.series1 },
        { label: "pods running", color: C.series2 },
        { label: "idle (over-provisioned)", color: C.series2 + "40", swatch: true },
      ]),
      plot,
    );

    const redraw = mountPlot(plot, (width) => {
      const lo = +floor.input.value;
      let idle = 0, running = 0, overMinutes = 0;
      const rows = week.map((d) => {
        const run = Math.min(Math.max(d.need, lo), hpa_max_pods);
        idle += run - d.need;
        running += run;
        if (run > d.need) overMinutes++;
        return { ...d, run };
      });
      title.textContent = `minReplicas = ${lo}: ${pct(idle / running)} of pod-hours are idle`;
      sub.textContent = `Over-provisioned ${pct(overMinutes / rows.length)} of the time · ` +
        `${num(idle / 60)} idle pod-hours per week. Drag the slider to move the floor.`;

      return Plot.plot({
        width, height: 280, marginLeft: 44, marginTop: 24, style,
        x: weekX,
        y: yAxis("pods", { domain: [0, 260] }),
        marks: [
          Plot.areaY(rows, { x: "minute", y1: "need", y2: "run", fill: C.series2, fillOpacity: 0.25 }),
          Plot.lineY(rows, { x: "minute", y: "need", stroke: C.series1, strokeWidth: 1.25 }),
          Plot.lineY(rows, { x: "minute", y: "run", stroke: C.series2, strokeWidth: 2 }),
          Plot.ruleX(rows, Plot.pointerX({ x: "minute", stroke: C.text2, strokeOpacity: 0.35 })),
          Plot.tip(rows, Plot.pointerX({
            x: "minute", y: "run",
            title: (d) => `${stamp(d.minute)}\nneeded ${d.need} · running ${d.run}\nidle ${d.run - d.need}`,
          })),
        ],
      });
    });
    floor.input.addEventListener("input", redraw);
  }
}

// ---- 3. Pod startup timeline -----------------------------------------------
{
  const root = document.getElementById("viz-startup");
  if (root) {
    const rows = phases.map((p) => ({ ...p, end: p.start + p.duration }));
    const total = rows.at(-1).end;
    const plot = el("div", { className: "viz-plot" });
    root.append(
      el("p", { className: "viz-title" }, `Adding one pod when there's no room on existing nodes: ≈ ${(total / 60).toFixed(1)} min`),
      el("p", { className: "viz-sub" }, "Rough estimates; your cloud, instance type and image size will differ."),
      plot,
    );
    mountPlot(plot, (width) => {
      const narrow = width < 560;
      return Plot.plot({
        width, height: narrow ? 420 : 310, marginLeft: narrow ? 8 : 230, marginRight: 40, marginTop: 8, marginBottom: 44, style,
        x: { label: "seconds since the pod was requested", labelAnchor: "center", labelArrow: "none", labelOffset: 38, grid: true, tickSize: 0, domain: [0, total + 20] },
        y: { domain: rows.map((d) => d.name), label: null, tickSize: 0, axis: narrow ? null : "left" },
        marks: [
          Plot.barX(rows, { x1: "start", x2: "end", y: "name", fill: C.series1, rx: 4, insetTop: narrow ? 22 : 4, insetBottom: 4 }),
          Plot.text(rows, { x: "end", y: "name", text: (d) => `${d.duration}s`, dx: 6, dy: narrow ? 9 : 0, textAnchor: "start", fill: C.text2 }),
          narrow ? Plot.text(rows, { x: () => 0, y: "name", text: "name", dy: -9, textAnchor: "start", fill: C.text, fontSize: 11 }) : null,
          Plot.ruleX([total], { stroke: C.text2, strokeDasharray: "4 3" }),
          Plot.tip(rows, Plot.pointerY({
            x: "end", y: "name",
            title: (d) => `${d.name}\n${d.start}s → ${d.end}s (${d.duration}s)`,
          })),
        ],
      });
    });
  }
}

// ---- 4. predict_linear explorer --------------------------------------------
{
  const root = document.getElementById("viz-predict");
  if (root) {
    const START = 9 * 60, END = 16 * 60; // Monday 09:00-16:00
    const title = el("p", { className: "viz-title" });
    const sub = el("p", { className: "viz-sub" });
    const win = slider({ label: "window", min: 2, max: 30, step: 1, value: 10, format: (v) => `${v} min` });
    const hor = slider({ label: "ahead", min: 1, max: 10, step: 1, value: 5, format: (v) => `${v} min` });
    const head = slider({ label: "headroom", min: 0, max: 10, step: 0.5, value: 0, format: (v) => `+${v}%` });
    const top = el("div", { className: "viz-plot" });
    const bottom = el("div", { className: "viz-plot" });
    root.append(
      title, sub,
      el("div", { className: "viz-controls" }, win.node, hor.node, head.node),
      legend([
        { label: "actual", color: C.series1 },
        { label: "predicted earlier", color: C.series2 },
        { label: "prediction above actual (enough pods)", color: C.neutral, swatch: true },
        { label: "prediction below actual (short)", color: C.critical, swatch: true },
      ]),
      top, bottom,
    );

    // Same math as PromQL predict_linear: least-squares line over the last `w`
    // samples, evaluated `h` samples past the newest one. The result is stored at
    // the minute it predicts, so it lines up with the traffic it was predicting.
    function compute() {
      const w = +win.input.value, h = +hor.input.value, k = 1 + +head.input.value / 100;
      const xbar = -(w - 1) / 2;
      let sxx = 0;
      for (let j = 0; j < w; j++) sxx += (-(w - 1) + j - xbar) ** 2;
      const rows = [];
      let short = 0;
      const errs = [];
      for (let t = START; t < END; t++) {
        const i = t - h; // the minute the prediction was made
        let sy = 0, sxy = 0;
        for (let j = 0; j < w; j++) {
          const y = observed[i - w + 1 + j];
          sy += y;
          sxy += (-(w - 1) + j - xbar) * y;
        }
        const pred = (sy / w + (sxy / sxx) * (h - xbar)) * k;
        const gap = (pred - observed[t]) / observed[t];
        if (gap < 0) short++;
        errs.push(Math.abs(gap));
        rows.push({ minute: t, actual: observed[t], pred, gap });
      }
      errs.sort((a, b) => a - b);
      return { rows, short: short / rows.length, p99: errs[Math.floor(errs.length * 0.99)] };
    }

    let state = compute();
    const x = {
      domain: [START, END],
      ticks: Array.from({ length: 8 }, (_, i) => START + i * 60),
      tickFormat: clock, label: null, tickSize: 0,
    };
    const lo = Math.min(...observed.slice(START, END)) * 0.95;
    const hi = Math.max(...observed.slice(START, END)) * 1.03;

    const redrawTop = mountPlot(top, (width) => Plot.plot({
      width, height: 260, marginLeft: 52, marginRight: 16, marginTop: 24, style,
      x: { ...x, axis: null },
      y: yAxis("requests / min", { domain: [lo, hi], tickFormat: "s" }),
      marks: [
        Plot.lineY(state.rows, { x: "minute", y: "actual", stroke: C.series1, strokeWidth: 1.25 }),
        Plot.lineY(state.rows, { x: "minute", y: "pred", stroke: C.series2, strokeWidth: 1.25 }),
        Plot.ruleX(state.rows, Plot.pointerX({ x: "minute", stroke: C.text2, strokeOpacity: 0.35 })),
        Plot.tip(state.rows, Plot.pointerX({
          x: "minute", y: "actual",
          title: (d) => `Mon ${clock(d.minute)}\nactual ${num(d.actual)}\npredicted ${num(d.pred)} (${d.gap >= 0 ? "+" : ""}${pct(d.gap, 1)})`,
        })),
      ],
    }));

    const LIM = 0.1; // fixed ±10% so the band visibly grows and shrinks as you drag
    const redrawBottom = mountPlot(bottom, (width) => Plot.plot({
      width, height: 140, marginLeft: 52, marginRight: 16, marginTop: 20, style,
      x,
      y: yAxis("predicted vs actual", { domain: [-LIM, LIM], ticks: [-0.1, -0.05, 0, 0.05, 0.1], tickFormat: (v) => `${v > 0 ? "+" : ""}${Math.round(v * 100)}%` }),
      marks: [
        Plot.areaY(state.rows, { x: "minute", y: (d) => Math.min(Math.max(d.gap, 0), LIM), fill: C.neutral, fillOpacity: 0.55 }),
        Plot.areaY(state.rows, { x: "minute", y: (d) => Math.max(Math.min(d.gap, 0), -LIM), fill: C.critical, fillOpacity: 0.85 }),
        Plot.ruleY([0], { stroke: C.text2, strokeWidth: 0.75 }),
        Plot.ruleX(state.rows, Plot.pointerX({ x: "minute", stroke: C.text2, strokeOpacity: 0.35 })),
      ],
    }));

    const update = () => {
      state = compute();
      title.textContent = `Short of actual traffic ${pct(state.short)} of the time`;
      sub.textContent = `Monday 09:00–16:00. 99% of predictions land within ±${pct(state.p99, 1)} of actual. ` +
        `Try a shorter window, a longer look-ahead, or some headroom.`;
      redrawTop();
      redrawBottom();
    };
    update();
    for (const s of [win, hor, head]) s.input.addEventListener("input", update);
  }
}
