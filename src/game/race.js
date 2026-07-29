/**
 * APEX GP — race session state.
 *
 * Owns everything that is true about the SESSION rather than about a car:
 * grid order, lap and sector timing, standings and gaps, flags, DRS
 * enablement, and the formation/countdown state machine.
 *
 * It never touches the scene graph or physics; it observes `Vehicle` instances
 * and produces a snapshot the HUD renders.
 *
 * PUBLIC API
 *   new RaceSession({ circuit, cars, totalLaps, playerIndex })
 *   session.start()                     jump straight to green
 *   session.update(dt)
 *   session.snapshot()                  -> HUD-ready object
 *   session.standings                   -> [{ index, code, gap, lap, ... }]
 *   session.phase                       'formation'|'countdown'|'green'|'finished'
 *   session.setFlag('green'|'yellow'|'red'|'sc')
 */

import { formatLapTime, formatGap } from '../hud/hud.js';

export class RaceSession {
  /**
   * @param {{circuit:object, cars:Array<{vehicle:object, entry:object, index:number}>, totalLaps?:number, playerIndex?:number}} o
   */
  constructor({ circuit, cars, totalLaps = 12, playerIndex = 0 }) {
    this.circuit = circuit;
    this.cars = cars;
    this.totalLaps = totalLaps;
    this.playerIndex = playerIndex;
    this.time = 0;
    this.phase = 'countdown';
    this.countdown = 3.5;
    this.flag = 'green';
    this.drsEnabled = false;      // becomes true after lap 2, as in the rules
    this.bestLapOverall = Infinity;
    this.bestSectors = [Infinity, Infinity, Infinity];

    this.state = cars.map((c, i) => ({
      index: i,
      code: c.entry.driver.code,
      name: c.entry.driver.name,
      number: c.entry.driver.number,
      colour: c.entry.team.primary,
      lap: 0,
      sector: 0,
      lapStart: 0,
      sectorStart: 0,
      lastLap: 0,
      bestLap: Infinity,
      currentSectors: [0, 0, 0],
      bestSectorTimes: [Infinity, Infinity, Infinity],
      sectorStatus: ['', '', ''],
      lastS: c.vehicle.trackS,
      distance: 0,
      position: i + 1,
      gap: 0,
      pitted: false,
      finished: false,
    }));
  }

  start() {
    this.phase = 'green';
    this.countdown = 0;
    for (const s of this.state) { s.lapStart = this.time; s.sectorStart = this.time; }
    return this;
  }

  setFlag(f) { this.flag = f; }

  update(dt) {
    this.time += dt;

    if (this.phase === 'countdown') {
      this.countdown -= dt;
      if (this.countdown <= 0) this.start();
      return;
    }

    const L = this.circuit.length;
    for (let i = 0; i < this.cars.length; i++) {
      const v = this.cars[i].vehicle;
      const st = this.state[i];
      const s = v.trackS;

      // Wrap detection: a big backwards jump means we crossed the line.
      let ds = s - st.lastS;
      if (ds < -L * 0.5) ds += L;
      else if (ds > L * 0.5) ds -= L;
      st.distance += ds;
      st.lastS = s;

      const lapProgress = st.distance / L;
      const lap = Math.floor(lapProgress) + 1;

      // Sector transitions.
      const sector = this.circuit.sectorOf(s);
      if (sector !== st.sector) {
        const prev = st.sector;
        const t = this.time - st.sectorStart;
        if (t > 1) {
          st.currentSectors[prev] = t;
          if (t < st.bestSectorTimes[prev]) st.bestSectorTimes[prev] = t;
          if (t < this.bestSectors[prev]) { this.bestSectors[prev] = t; st.sectorStatus[prev] = 'purple'; }
          else if (t <= st.bestSectorTimes[prev] + 1e-6) st.sectorStatus[prev] = 'green';
          else st.sectorStatus[prev] = 'yellow';
        }
        st.sectorStart = this.time;
        st.sector = sector;
      }

      if (lap !== st.lap && lap > st.lap) {
        const lapTime = this.time - st.lapStart;
        if (st.lap >= 1 && lapTime > 5) {
          st.lastLap = lapTime;
          if (lapTime < st.bestLap) st.bestLap = lapTime;
          if (lapTime < this.bestLapOverall) this.bestLapOverall = lapTime;
        }
        st.lapStart = this.time;
        st.lap = lap;
        if (lap > this.totalLaps) st.finished = true;
      }
      st.lap = Math.max(st.lap, lap);
    }

    // DRS becomes available from lap 3.
    this.drsEnabled = (this.state[this.playerIndex]?.lap ?? 1) >= 3;

    this._rank();
    if (this.state.every((s) => s.finished)) this.phase = 'finished';
  }

  _rank() {
    const sorted = [...this.state].sort((a, b) => b.distance - a.distance);
    const leader = sorted[0];
    sorted.forEach((s, i) => {
      s.position = i + 1;
      // Gap approximated from distance at the leader's average pace.
      const dd = leader.distance - s.distance;
      const pace = Math.max(20, this.cars[s.index].vehicle.speed || 55);
      s.gap = i === 0 ? 0 : dd / pace;
    });
    this.standings = sorted;
  }

  /** Everything the HUD needs, in HUD-friendly shapes. */
  snapshot(index = this.playerIndex) {
    const st = this.state[index];
    const now = this.time - st.lapStart;
    const best = this.state.reduce((m, s) => Math.min(m, s.bestLap), Infinity);
    return {
      phase: this.phase,
      lap: Math.min(Math.max(1, st.lap), this.totalLaps),
      totalLaps: this.totalLaps,
      currentLapText: formatLapTime(now),
      lastLapText: formatLapTime(st.lastLap),
      bestLapText: formatLapTime(st.bestLap),
      sectorStatus: st.sectorStatus,
      delta: st.bestLap < Infinity ? now - st.bestLap * (this.circuit.sectorOf(this.cars[index].vehicle.trackS) + 1) / 3 : 0,
      deltaText: st.bestLap < Infinity ? formatDelta(now - (st.bestLap * (this.circuit.sectorOf(this.cars[index].vehicle.trackS) + 1)) / 3) : '',
      flag: this.flag,
      drsEnabled: this.drsEnabled,
      bestOverall: best,
      standings: (this.standings ?? this.state).map((s) => ({
        index: s.index,
        code: s.code,
        colour: s.colour,
        gapText: s.position === 1 ? 'LEADER' : formatGap(s.gap),
        position: s.position,
      })),
      countdown: this.countdown,
    };
  }

  /** Positions for the minimap. */
  carDots() {
    return this.cars.map((c, i) => ({
      index: i,
      s: c.vehicle.trackS,
      lateral: c.vehicle.trackLateral,
      colour: this.state[i].colour,
    }));
  }
}

function formatDelta(d) {
  if (!isFinite(d)) return '';
  return `${d >= 0 ? '+' : '-'}${Math.abs(d).toFixed(3)}`;
}
