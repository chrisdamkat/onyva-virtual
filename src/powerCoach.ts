export function powerCue(watts: number, target: number): string {
  if (target === 0) return 'COAST';
  const delta = watts - target;
  if (Math.abs(delta) <= target * 0.1) return '';
  const arrow = delta < 0 ? '↑' : '↓';
  return arrow.repeat(Math.abs(delta) > target * 0.25 ? 2 : 1);
}

export class PowerCoach {
  private samples: { time: number; watts: number }[] = [];
  private pending = '';
  private since = 0;
  private visible = '';

  reset(): void {
    this.samples.length = 0;
    this.pending = this.visible = '';
  }

  update(time: number, watts: number, target: number) {
    const last = this.samples.at(-1);
    if (last && (time < last.time || time - last.time > 2)) this.reset();
    this.samples.push({ time, watts });
    const start = time - 2;
    while (this.samples.length > 1 && this.samples[1].time <= start) this.samples.shift();

    // Weight each reading by its duration so slow frames don't bias the average.
    let energy = 0;
    for (let i = 1; i < this.samples.length; i++) {
      const prev = this.samples[i - 1];
      energy += prev.watts * (this.samples[i].time - Math.max(start, prev.time));
    }
    const duration = time - Math.max(start, this.samples[0].time);
    const average = duration > 0 ? energy / duration : watts;
    const cue = powerCue(Math.round(average), target);
    if (cue !== this.pending) {
      this.pending = cue;
      this.since = time;
    }
    if (!cue || target === 0 || time - this.since >= 0.35) this.visible = cue;
    else if (cue[0] !== this.visible[0]) this.visible = '';
    return { cue: this.visible, adjustment: Math.round(target - average) };
  }
}
