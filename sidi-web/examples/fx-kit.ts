import { Event, File, NoteOffEvent, NoteOnEvent, PitchBendRangeEventsFactory, PitchWheelEvent, Track } from "@perry-rylance/midi";
import {
    DecayEvent, AttackEvent, MainVolumeEvent, FilterCutoffEvent, FilterEnableEvent, FilterHighPassEvent, FilterLowPassEvent, FilterBandPassEvent, FilterResonanceEvent,
    NoiseEvent, Oscillator3MuteEvent, PulseEvent, PulseWidthEvent, ReleaseEvent, ResetEvent, RingEvent, SawEvent, SustainEvent, SyncEvent, TestEvent, TriangleEvent
} from "../src/Grammar";

// NB: At 120bpm and 500 ppqn a tick is exactly 1ms, so everything below is written in milliseconds
const msPerQuarter = 500;

// NB: Every voice sits on this key and is moved around with the pitch wheel, which with a range
// this wide reaches from about 4 semitones below key 0 to the top of the keyboard. That makes
// "pitch" in these effects a plain MIDI note number, fractions allowed.
export const base = 60;
export const bendRange = 64;

export type Waveform = "triangle" | "saw" | "pulse" | "noise";

export const lerp = (from: number, to: number, t: number) => from + (to - from) * t;

// NB: The envelope and filter values are 4 bit on the chip, so these take 0 - 15 and scale to the 7 bit CC range
export const nib = (value: number) => Math.round(value / 15 * 127);

// NB: Seeded, so the "random" effect is the same every time
export const mulberry32 = (seed: number) => () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

/** One effect's clock, in ms from the start of that effect */
export class Scene
{
    constructor(private readonly sink: (ms: number, events: Event[]) => void) {}

    // NB: Empty batches are dropped, they'd advance the timeline's clock without emitting an event to carry the delta
    at(ms: number, ...events: Event[]) { if (events.length) this.sink(ms, events); }

    /** Calls back every `step` ms from `from` to `to` inclusive, with progress 0 - 1 */
    run(from: number, to: number, step: number, fn: (progress: number, ms: number) => Event | Event[])
    {
        for (let ms = from; ms <= to; ms += step)
            this.at(ms, ...[fn(to === from ? 1 : (ms - from) / (to - from), ms)].flat());
    }
}

export type Effect = { name: string, play: (scene: Scene) => number };

// NB: Puts all three oscillators and the chip-wide filter state somewhere neutral. Reset (CC 121)
// is per oscillator and leaves the chip-wide settings alone, so those are cleared by hand.
export const clean = (): Event[] => [
    ...[0, 1, 2].map(oscillator => new ResetEvent(0, oscillator)),
    new FilterLowPassEvent(0, false),
    new FilterBandPassEvent(0, false),
    new FilterHighPassEvent(0, false),
    new FilterResonanceEvent(0, 0),
    new Oscillator3MuteEvent(0, false),
    new MainVolumeEvent(0, 127)
];

type VoiceOptions = { waves: Waveform[], a?: number, d?: number, s?: number, r?: number, pw?: number, filter?: boolean };

// NB: Envelope values are the chip's 0 - 15 nibbles, see nib()
export const voice = (oscillator: number, { waves, a = 0, d = 0, s = 15, r = 0, pw = 0x40, filter = false }: VoiceOptions): Event[] => [
    ...PitchBendRangeEventsFactory.create(oscillator, bendRange),
    new AttackEvent(0, oscillator, nib(a)),
    new DecayEvent(0, oscillator, nib(d)),
    new SustainEvent(0, oscillator, nib(s)),
    new ReleaseEvent(0, oscillator, nib(r)),
    new PulseWidthEvent(0, oscillator, pw),
    new FilterEnableEvent(0, oscillator, filter),
    ...wave(oscillator, ...waves)
];

export const wave = (oscillator: number, ...waves: Waveform[]): Event[] => [
    new TriangleEvent(0, oscillator, waves.includes("triangle")),
    new SawEvent(0, oscillator, waves.includes("saw")),
    new PulseEvent(0, oscillator, waves.includes("pulse")),
    new NoiseEvent(0, oscillator, waves.includes("noise"))
];

export const bend = (oscillator: number, key: number) => new PitchWheelEvent(0, oscillator, Math.max(-1, Math.min(1, (key - base) / bendRange)));
export const on = (...oscillators: number[]) => oscillators.map(oscillator => new NoteOnEvent(0, oscillator, base));
export const off = (...oscillators: number[]) => oscillators.map(oscillator => new NoteOffEvent(0, oscillator, base));

/** Moves a stack of oscillators together, each detuned by its own amount in semitones */
export const bendAll = (key: number, detunes: number[]) => detunes.map((detune, oscillator) => bend(oscillator, key + detune));

export const sine = (phase: number) => Math.sin(phase * Math.PI * 2);

/**
 * Lays the effects end to end, `gap` ms apart. `ppqn` sets the resolution: at 120bpm a tick is
 * 500 / ppqn ms, so the default 500 is 1ms and 2000 is 0.25ms (a 4kHz event rate).
 */
export const renderEffects = (effects: Effect[], { ppqn = 500, gap = 450 } = {}): File =>
{
    const ticksPerMs = ppqn / msPerQuarter;
    const timeline: { tick: number, events: Event[] }[] = [];

    let cursor = 0;

    for (const { play } of effects)
    {
        const origin = cursor;
        const length = play(new Scene((ms, events) => timeline.push({ tick: Math.round((origin + ms) * ticksPerMs), events })));

        cursor += length + gap;
    }

    let last = 0;

    // NB: Array.prototype.sort is stable, so events stay in the order they were scheduled within a tick
    const events = timeline
        .sort((a, b) => a.tick - b.tick)
        .flatMap(({ tick, events }) => {
            // NB: A tick's events share one delta, carried by the first
            events.forEach((event, i) => event.delta = i ? 0 : tick - last);
            last = tick;
            return events;
        });

    // NB: Track.events() spreads its argument into push(), which overflows the stack for very long songs
    const track = new Track();
    events.forEach(event => track.events.push(event));

    const file = new File().tracks([track]);

    file.resolution.ticksPerQuarterNote = ppqn;

    return file;
};
