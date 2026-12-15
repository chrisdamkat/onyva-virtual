import { expect, it } from 'vitest';
import { PowerCoach, powerCue } from './powerCoach.ts';

it('keeps the 10% boundaries quiet and doubles the arrow only beyond 25%', () => {
  expect([149, 150, 179, 180, 220, 221, 250, 251].map(w => powerCue(w, 200)))
    .toEqual(['↑↑', '↑', '↑', '', '', '↓', '↓', '↓↓']);
});

it('delays coaching, weights two seconds of uneven readings and discards stale efforts', () => {
  const coach = new PowerCoach();
  expect(coach.update(0, 100, 200).cue).toBe('');
  expect(coach.update(0.3, 100, 200).cue).toBe('');
  expect(coach.update(0.5, 200, 200).cue).toBe('↑↑');
  coach.update(1, 200, 200);
  expect(coach.update(2, 200, 200).adjustment).toBe(25);
  expect(coach.update(2.5, 200, 200).cue).toBe('');
  expect(coach.update(2.6, 200, 0).cue).toBe('COAST');
  expect(coach.update(30, 350, 200).cue).toBe('');
  expect(coach.update(30.5, 350, 200)).toEqual({ cue: '↓↓', adjustment: -150 });
  coach.reset();
  expect(coach.update(31, 200, 200)).toEqual({ cue: '', adjustment: 0 });
});
