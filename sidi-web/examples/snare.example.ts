import { ChannelAftertouchEvent, Event, File, NoteOffEvent, NoteOnEvent, PitchBendRangeEventsFactory, PitchWheelEvent, Track } from "@perry-rylance/midi";
import { AdsrWorkaroundChannelEvent, AdsrWorkaroundGlobalEvent, DecayEvent, FilterBandPassEvent, FilterCutoffEvent, FilterEnableEvent, FilterHighPassEvent, FilterLowPassEvent, FilterResonanceEvent, NoiseEvent, PulseEvent, PulseWidthEvent, ResetEvent, SawEvent, SustainEvent, TriangleEvent } from "../src/Grammar";
import { channel, repeat } from "@perry-rylance/midi-macros";
import yargs from "yargs";
import { hideBin } from "yargs/helpers";

const ppqn = 480;

// NB: At the default 120bpm a tick is 60000 / 120 / 480 ms
const msPerTick = 60000 / 120 / ppqn;

// NB: One voice, time-sliced (1 tick ~ 1ms) between sources. A patch is a list of segments, each
// covering a span of milliseconds and cycling through one or more waves, one per step, with the
// pitch (and optionally the filter cutoff) interpolated across the segment.
//
// Release is 0 on purpose. The SID's rate counter only recaptures a faster rate after it wraps (the
// ADSR bug), so a long release delays the next hit's attack by up to ~30ms. Shape the tail with
// decay and sustain instead, and let the note off cut it. The ADSR workaround holds the envelope at
// peak for the first 30ms.

const hz = (frequency: number) => 69 + 12 * Math.log2(frequency / 440);

// NB: Letters are the waveforms: p pulse, t triangle, s saw, n noise
type Wave = { wave: string, key: [number, number], filter?: [number, number] };
type Segment = { ms: [number, number], step?: number, waves: Wave[] };
type Patch = {
    segments: Segment[],
    end: number,                                    // NB: Note off, ms
    decay: number, sustain: number,
    filter?: { lp?: boolean, bp?: boolean, hp?: boolean, resonance: number },
    pulseWidth?: number
};

const noise = (from: number, to = from, filter?: [number, number]): Wave => ({ wave: "n", key: [from, to], filter });
const tone = (wave: string, from: number, to = from): Wave => ({ wave, key: [from, to] });

// NB: Keys are MIDI note numbers, hz() above converts if you'd rather think in frequency. Noise "key"
// is its brightness: roughly 48 is ~1kHz centroid, 60 ~2kHz, 72 ~3kHz, 84 ~4.5kHz, 96 ~6.5kHz, and
// it saturates around 107 as the frequency register tops out.
//
// The first five were fitted by measurement, not by ear, against reference recordings (band energy per
// time window, and the envelope). They share the shape of the references: a bright noise burst,
// a tonal body that peaks 30-60ms in, then noise. Patches ending in a hard cut use decay 0 with
// sustain setting the tail level, since a decay slower than release stalls the note off by up to
// ~33ms (the ADSR bug again), whereas the decaying ones only get a late, inaudible cut.
const patches: Record<string, Patch> = {
    kursh: {
        end: 200, decay: 0, sustain: 127,
        segments: [
            { ms: [0, 10], step: 1, waves: [{ wave: "n", key: [62, 62] }] },
            { ms: [10, 200], step: 2, waves: [{ wave: "n", key: [56, 56] }, { wave: "t", key: [65, 65] }] }
        ]
    },
    punch: {
        end: 200, decay: 0, sustain: 95,
        segments: [
            { ms: [0, 8], step: 1, waves: [{ wave: "n", key: [78, 78] }] },
            { ms: [8, 14], step: 2, waves: [{ wave: "n", key: [76, 76] }, { wave: "p", key: [52, 45] }] },
            { ms: [14, 64], step: 1, waves: [{ wave: "p", key: [52, 45] }] },
            { ms: [64, 200], step: 3, waves: [{ wave: "n", key: [76, 84] }] }
        ]
    },
    tooch: {
        end: 160, decay: 0, sustain: 111,
        segments: [
            { ms: [0, 10], step: 1, waves: [{ wave: "n", key: [84, 84] }] },
            { ms: [10, 30], step: 2, waves: [{ wave: "n", key: [92, 92] }, { wave: "n", key: [92, 92] }, { wave: "p", key: [67, 55] }] },
            { ms: [30, 60], step: 1, waves: [{ wave: "p", key: [67, 55] }] },
            { ms: [60, 160], step: 3, waves: [{ wave: "n", key: [83, 83] }] }
        ]
    },
    toosh: {
        end: 255, decay: 64, sustain: 8,
        segments: [
            { ms: [0, 10], step: 1, waves: [{ wave: "n", key: [84, 84] }] },
            { ms: [10, 24], step: 2, waves: [{ wave: "n", key: [98, 98] }, { wave: "n", key: [98, 98] }, { wave: "t", key: [56, 48] }] },
            { ms: [24, 63], step: 1, waves: [{ wave: "t", key: [56, 48] }] },
            { ms: [63, 285], step: 3, waves: [{ wave: "n", key: [78, 64] }] }
        ]
    },
    tursh: {
        end: 110, decay: 64, sustain: 24,
        segments: [
            { ms: [0, 8], step: 1, waves: [{ wave: "n", key: [88, 88] }] },
            { ms: [8, 24], step: 2, waves: [{ wave: "n", key: [96, 96] }, { wave: "n", key: [96, 96] }, { wave: "n", key: [96, 96] }, { wave: "n", key: [96, 96] }, { wave: "p", key: [52, 55] }] },
            { ms: [24, 60], step: 1, waves: [{ wave: "p", key: [52, 55] }] },
            { ms: [60, 135], step: 3, waves: [{ wave: "n", key: [93, 93] }] }
        ]
    },
    // NB: Earlier hand-tuned patch: pulse click and body, then a band pass swept noise tail
    punchy: {
        end: 190, decay: 0x28, sustain: 0,
        filter: { bp: true, resonance: 80 },
        segments: [
            { ms: [0, 2], waves: [tone("p", 72)] },
            { ms: [2, 14], step: 1, waves: [tone("p", 61, 55)] },
            { ms: [14, 30], step: 2, waves: [noise(76), noise(76), tone("p", 55)] },
            { ms: [30, 60], step: 3, waves: [noise(76, 70)] },
            { ms: [60, 180], step: 3, waves: [noise(70, 62, [60, 30])] }
        ]
    }
};

// NB: Other arguments (the file, --watch) belong to scripts/generate-wav.ts, so don't be strict about them
const { patch: selected } = yargs(hideBin(process.argv))
    .option("patch", { type: "string", choices: Object.keys(patches), default: "tooch", describe: "Which snare patch to render" })
    .strict(false)
    .help(false)
    .version(false)
    .parseSync();

const oscillator = 2;      // NB: The voice this drum lives on
const pitch = 54;           // NB: Note on key, everything is a bend relative to this
const bendRange = 64;       // NB: Semitones, so the noise can reach well up the register

const bend = (key: number) => (key - pitch) / bendRange;

type Step = { ms: number, events: (delta: number) => Event[] };

const schedule = (steps: Step[], totalTicks: number): Event[] => {

    const sorted = steps
        .map((step, index) => ({ ...step, tick: Math.round(step.ms / msPerTick), index }))
        .sort((a, b) => a.tick - b.tick || a.index - b.index);

    let cursor = 0;

    const events = sorted.flatMap(step => {
        const delta = step.tick - cursor;
        cursor = step.tick;
        return step.events(delta);
    });

    return [...events, new ChannelAftertouchEvent(Math.max(0, totalTicks - cursor))];

};

// NB: A tick's events share one delta, carried by the first
const first = (delta: number, events: Event[]) => { events[0].delta = delta; return events; };

const lerp = (range: [number, number], t: number) => range[0] + (range[1] - range[0]) * t;

const snare = (patch: Patch) => {

    const steps: Step[] = [];
    const at = (ms: number, events: (delta: number) => Event[]) => steps.push({ ms, events });

    // NB: Control register changes are batched per tick and flushed together, so waveform swaps never
    // expose an all-zero waveform to the chip. First event in a tick takes the delta.
    for (const { ms: [from, to], step = 1, waves } of patch.segments)
    {
        for (let ms = from, i = 0; ms < to; ms += step, i++)
        {
            const t = (ms - from) / (to - from);
            const { wave, key, filter } = waves[i % waves.length];

            at(ms, delta => first(delta, [
                ...(ms === 0 ? [new PulseWidthEvent(0, 0, patch.pulseWidth ?? 0x40)] : []),
                ...(filter ? [new FilterCutoffEvent(0, Math.round(lerp(filter, t)))] : []),
                new FilterEnableEvent(0, 0, !!filter),
                new PitchWheelEvent().amount(bend(lerp(key, t))),
                new PulseEvent(0, 0, wave.includes("p")),
                new TriangleEvent(0, 0, wave.includes("t")),
                new SawEvent(0, 0, wave.includes("s")),
                new NoiseEvent(0, 0, wave.includes("n"))
            ]));
        }
    }

    // NB: Same tick, after the first segment's waveform events (stable sort)
    at(0, () => [new NoteOnEvent().key(pitch)]);
    at(patch.end, delta => [new NoteOffEvent(delta).key(pitch)]);

    // NB: Starts from a reset oscillator (CC 121), so nothing a previous sound left behind (waveform,
    // pulse width, envelope, filter routing, bend and bend range) leaks into this one, and the
    // oscillator can be handed to other sounds in between. It restores release to 0, which this
    // drum relies on (see above). The filter mode and resonance are chip-wide and not reset by it,
    // so they're set here, and other voices routed through the filter will hear them.
    return [
        new ResetEvent(),
        new FilterLowPassEvent().enabled(!!patch.filter?.lp),
        new FilterBandPassEvent().enabled(!!patch.filter?.bp),
        new FilterHighPassEvent().enabled(!!patch.filter?.hp),
        new FilterResonanceEvent().value(patch.filter?.resonance ?? 0),
        ...PitchBendRangeEventsFactory.create(oscillator, bendRange),
        new DecayEvent().value(patch.decay),
        new SustainEvent().value(patch.sustain),
        ...schedule(steps, ppqn)
    ];

};

const patch = patches[selected];

const file = new File()
    .tracks([
        new Track().events([
            new AdsrWorkaroundGlobalEvent(0, true),
            ...( [0, 1, 2].map(channel => new AdsrWorkaroundChannelEvent(0, channel, true)) )
        ]),
        new Track().events([
            ...channel(oscillator, repeat(8, snare(patch)))
        ])
    ]);

file.resolution.ticksPerQuarterNote = ppqn;

export default file;
