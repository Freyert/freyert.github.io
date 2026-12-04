---
layout: default
author: Fulton Byrne
title: "Autoscaling Should Lead Traffic, Not Chase It"
---

I recently encountered a Horizontal Pod Autoscaling (HPA) configuration that given
a few minor tweaks resulted in a major benefit. This experience reframed HPA's
as the _highest_ leverage point within any kubernetes cluster. Control the HPAs
and control the world.

This led me to reminesce about a story I had heard from a coworker and have
heard elsewhere in tech apocrypha. Company X spends a lot of money, an engineer
realizes that the staging virtual machines stay on 24/7, but are only used during
the day. A script is written to turn the machines off at night and voila: 50% cost
savings.

Now, turning off production at night is a bad idea, but clearly traffic follows
the sun. However, my HPA policies, well, they have limits. Specifically
the `min_replicas`. When I started thinking about the interplay between
`min_replicas` and the target metric I got confused and wrote this blog post.

Through my exploration (with an LLM mind you) I organized my thoughts. I
now think one should _disregard_ `min_replicas` and make use of short window [`predict_linear`](https://prometheus.io/docs/prometheus/latest/querying/functions/#predict_linear)
to _lead_ traffic spikes. The rest of this post is a summary of my exploration
for my own reference and others as summarized by the LLM.

## A week of traffic

Traffic is modeled as a daily cycle: lowest at 4 AM, peaking at 4 PM,
2,000 requests/minute at the trough and 25,000 at the peak. Weekends get 60%
of weekday traffic.

```python
log_mid = np.log(np.sqrt(trough_rpm * peak_rpm))   # geometric midpoint
log_amp = np.log(peak_rpm / trough_rpm) / 2
daily_lograte = log_mid + log_amp * -np.cos(2 * np.pi * (hour_of_day - trough_hr) / 24)

expected = np.exp(daily_lograte) * weekday_factor
observed = rng.poisson(expected)
```

Two choices keep this realistic without much effort:

* **The cycle lives inside `exp()`.** Traffic can never go negative, and the
  wave gets a long, flat overnight low with a sharper afternoon peak, which is
  the shape real traffic tends to have.
* **Request counts are Poisson.** Poisson is the standard model for "how many
  independent events happen in a window." It only produces whole numbers 0 or
  greater, and its noise grows with the rate.

<div id="viz-traffic" class="viz"><noscript><img src="/assets/2026-12-04-predictive-autoscaling/traffic-week.png" alt="A simulated week of HTTP traffic"></noscript></div>

Given a capacity of 120 requests/minute per pod, the number of pods we
*need* is just `ceil(requests / 120)`. Conveniently, that's also what an HPA
scaling on requests per second computes:

```python
pods = np.ceil(observed / reqs_per_pod)
```

## What a static floor costs

The HPA has one tool for anticipating load: `minReplicas`. Here's a common
policy: a service owner sets the minimum high enough that during peak traffic
the service won't have to take giant steps to reach the peak.

<div id="viz-waste" class="viz"><noscript><img src="/assets/2026-12-04-predictive-autoscaling/hpa-min-waste.png" alt="Pods needed vs. pods running with minReplicas=125"></noscript></div>

Everything shaded is a pod we're paying for and not using. In this simulation
that's **44% of all pod-hours**, and the service is over-provisioned **78% of
the time**. The floor only matters during the lulls, and during the lulls it's
far too high. Drag the slider to try other floors: the waste falls quickly as
the floor comes down, which is exactly the safety margin the owner was trying
to buy.

Simulating the HPA's limits takes one line, because that's exactly what
`np.clip` does:

```python
provisioned = np.clip(pods, hpa_min_pods, hpa_max_pods)
excess = provisioned - pods
```

## Why owners set the floor so high

Service owners keep the minimum so far above what's needed because scaling is
*inelastic*. It takes time to provision new nodes and pods on Kubernetes.
Here's a rough estimate of adding one pod when there's no room on the existing
nodes:

<div id="viz-startup" class="viz"><noscript><img src="/assets/2026-12-04-predictive-autoscaling/pod-startup.png" alt="Pod startup timeline when a new node must be provisioned"></noscript></div>

That's about three and a half minutes, most of it waiting on the cloud
provider for a VM. If the load is already in the system, it takes time before
the system becomes *aware* of it and even more time before the system is
*ready* to handle it. By the time the HPA finishes scaling up, the pods may no
longer be needed. How wasteful.

A high `minReplicas` is a reasonable defense against that delay. It's just an
expensive one.

## Leading traffic with Prometheus

That brings me to my core thesis: **autoscaling needs to be proactive rather
than reactive.** Our input (HTTP requests) should shape our output (the number
of provisioned pods), and it should do so *before* the requests arrive.

Let's assume a very simple HPA, without min or max replicas, scaling on a
Prometheus metric. The goal is to build a metric that correctly *leads*
traffic. Fair warning: I haven't run these in production. They're ideas, tested
only against the simulation.

### Current traffic

```yaml
- record: web:rps:current
  expr: sum(rate(http_requests_total{app="web"}[1m]))
```

Scale on current traffic. *BEEP*, wrong answer. By definition this can't lead.

### Last week, shifted

```yaml
- record: web:rps:baseline
  expr: sum(rate(http_requests_total{app="web"}[5m] offset 6d23h55m))
```

Traffic at this time last week is a surprisingly strong forecast. It even has a
name, the *seasonal naive* forecast, and fancier models are routinely compared
against it. `offset 1w` would give the rate at the same moment last week;
`6d23h55m` looks five minutes further ahead, so pods get requested before the
usual rise.

It leads! But what if something unusual is happening today?

### The current trend, projected forward

```yaml
- record: web:rps:trend
  expr: predict_linear(web:rps:current[10m], 300)
```

`predict_linear` fits a straight line to the last 10 minutes and extrapolates
it 300 seconds ahead. If traffic is climbing quickly, this scales for where
traffic *will be* once new pods are ready.

To see how well that works, I reimplemented `predict_linear` in NumPy. It's a
rolling least-squares fit, vectorized so it doesn't loop:

```python
def predict_linear(y, window, horizon):
    x = np.arange(window) - (window - 1)          # ..., -2, -1, 0 (0 = now)
    xc = x - x.mean()
    win = sliding_window_view(y.astype(float), window)
    slope = win @ xc / (xc @ xc)
    pred = win.mean(axis=1) + slope * (horizon - x.mean())
    return np.concatenate([np.full(window - 1, np.nan), pred])
```

Then I lined each prediction up with the minute it was predicting and compared
it to what actually happened, over Monday's ramp:

<div id="viz-predict" class="viz"><noscript><img src="/assets/2026-12-04-predictive-autoscaling/predict-linear.png" alt="predict_linear compared with actual traffic on Monday's ramp"></noscript></div>

The two lines are nearly identical. The bottom panel shows the difference:
even at the extremes, the prediction stays within about **4%** of actual
traffic. It isn't biased in either direction, either. It's above about half
the time and below about half the time, so on its own it would be a few
percent short roughly half the time. A small fixed headroom on top covers
that: set the headroom slider to +4% and the shortfall almost disappears. Try
a shorter window too. It reacts faster, but the noise makes the prediction
jump around.

A 4% error at the extremes (in a very simple simulation) is not only something
I can live with, it would be an *incredible* improvement over the static floor
from earlier. That's *serious* cash.

### Putting them together

PromQL has no `max(a, b)` for two separate queries, but `(a > b) or b` does
the same job: `a > b` keeps `a` only where it's larger, and `or` fills in `b`
everywhere else.

```yaml
- record: web:rps:target
  expr: |
    ((web:rps:baseline > web:rps:trend) or web:rps:trend) > web:rps:current
    or web:rps:current
```

Last week's pattern sets the baseline, the trend catches today's surprises,
and current traffic is the fallback when last week has no data. A tool like
[KEDA](https://keda.sh/docs/latest/scalers/prometheus/) can then scale on
`web:rps:target` directly.

Two things to watch:

* **`predict_linear` overshoots.** At the peak it keeps extrapolating upward
  just as traffic levels off, and a short burst can project a huge number.
  Capping it, e.g. `clamp_max(web:rps:trend, 3 * web:rps:current)`, keeps one
  spike from triggering a stampede.
* **Last week isn't always the same as this week.** If traffic has grown 15%,
  the baseline will be 15% short every minute. Multiplying it by the recent
  week-over-week ratio, e.g. `rate(...[1h]) / rate(...[1h] offset 1w)`, gives
  you "last week's shape at this week's level."

## Wrapping up

A static `minReplicas` is a defense against slow scaling, and it pays for
that defense all night and all weekend: 44% of pod-hours in this simulation.
Traffic is predictable enough that we don't have to pay that much. Last week's
traffic tells you what's probably coming, a short linear trend tells you when
today is different, and both are a few lines of PromQL.

<script type="module" src="/assets/2026-12-04-predictive-autoscaling/charts.js"></script>
