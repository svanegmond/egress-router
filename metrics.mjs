const NAME = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const escapeLabel = (value) => value.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, '\\"');
const labelText = (labels) => {
  const entries = Object.entries(labels ?? {});
  return entries.length === 0 ? "" : `{${entries.map(([key, value]) => `${key}="${escapeLabel(value)}"`).join(",")}}`;
};

const DEFAULT_BUCKETS = Object.freeze([0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30]);

/**
 * Prometheus text exposition, no client library: labelled counters and histograms built by hand, same shape as
 * `server/host.ts`'s Metrics. Every label here must come from a bounded, known set (egressor id, upstream id, credential
 * name, a fixed outcome enum, an HTTP status code) -- never a raw path, header, or other value a caller controls, so
 * the series count stays bounded regardless of traffic shape.
 */
export class Metrics {
  #counters = new Map();
  #histograms = new Map();
  #collected = [];

  counter(name, help) {
    if (!NAME.test(name)) throw new Error(`bad metric name ${name}`);
    const entry = this.#counters.get(name) ?? { help, values: new Map() };
    this.#counters.set(name, entry);
    return {
      inc(labels = {}, by = 1) {
        const key = JSON.stringify(labels);
        const current = entry.values.get(key) ?? { labels, value: 0 };
        current.value += by;
        entry.values.set(key, current);
      },
    };
  }

  /** Every series of a counter as `{ labels, value }`. */
  read(name) {
    return [...(this.#counters.get(name)?.values.values() ?? [])].map(({ labels, value }) => ({ labels, value }));
  }

  /** A series computed at render time, never stored: `read()` returns `{ labels, value }[]`. `type` is "gauge" or "counter". */
  collect(name, help, type, read) {
    if (!NAME.test(name)) throw new Error(`bad metric name ${name}`);
    this.#collected.push({ name, help, type, read });
  }

  histogram(name, help, buckets = DEFAULT_BUCKETS) {
    if (!NAME.test(name)) throw new Error(`bad metric name ${name}`);
    const entry = this.#histograms.get(name) ?? { help, buckets, values: new Map() };
    this.#histograms.set(name, entry);
    return {
      observe(labels, value) {
        const key = JSON.stringify(labels ?? {});
        const current = entry.values.get(key) ?? { labels: labels ?? {}, counts: new Array(buckets.length).fill(0), sum: 0, count: 0 };
        for (let i = 0; i < buckets.length; i++) if (value <= buckets[i]) current.counts[i] += 1;
        current.sum += value;
        current.count += 1;
        entry.values.set(key, current);
      },
    };
  }

  render() {
    const lines = [];
    for (const [name, counter] of this.#counters) {
      lines.push(`# HELP ${name} ${counter.help}`, `# TYPE ${name} counter`);
      for (const { labels, value } of counter.values.values()) lines.push(`${name}${labelText(labels)} ${value}`);
    }
    for (const [name, hist] of this.#histograms) {
      lines.push(`# HELP ${name} ${hist.help}`, `# TYPE ${name} histogram`);
      for (const { labels, counts, sum, count } of hist.values.values()) {
        for (let i = 0; i < hist.buckets.length; i++) lines.push(`${name}_bucket${labelText({ ...labels, le: String(hist.buckets[i]) })} ${counts[i]}`);
        lines.push(`${name}_bucket${labelText({ ...labels, le: "+Inf" })} ${count}`);
        lines.push(`${name}_sum${labelText(labels)} ${sum}`);
        lines.push(`${name}_count${labelText(labels)} ${count}`);
      }
    }
    for (const { name, help, type, read } of this.#collected) {
      lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
      for (const { labels, value } of read()) lines.push(`${name}${labelText(labels)} ${value}`);
    }
    return `${lines.join("\n")}\n`;
  }
}
