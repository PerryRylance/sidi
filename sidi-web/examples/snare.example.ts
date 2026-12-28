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

type Waveform = "pulse" | "triangle" | "saw" | "noise";

/** A MIDI note number. For a tone it's the pitch, for noise it's the brightness (see the guide above the patches) */
type Key = number;

/** Start and end, interpolated linearly across whatever it's attached to */
type Sweep<T = number> = [from: T, to: T];

type Wave = {
    /** What to play for this step. An array layers waveforms, but noise locks up when combined with another */
    wave: Waveform | Waveform[],
    key: Sweep<Key>,
    /** Route this step through the filter, sweeping the cutoff (0 - 127) */
    filter?: Sweep
};

type Segment = {
    /** Start and end, in ms from the note on */
    ms: Sweep,
    /** Ms between steps, default 1. Each step plays the next entry of waves, wrapping round */
    step?: number,
    waves: Wave[]
};

type Patch = {
    segments: Segment[],
    /** When the note off lands, in ms. A slow decay delays the actual cut by up to ~33ms (the ADSR bug) */
    end: number,
    /** 0 - 127, mapped to the SID's 4 bit envelope. Use 0 for a hard cut, see the guide above the patches */
    decay: number,
    /** 0 - 127. Sets the tail level when decay is 0 */
    sustain: number,
    /** Filter mode and resonance (0 - 127) are chip-wide. Cutoff is swept per wave, see Wave.filter */
    filter?: { lp?: boolean, bp?: boolean, hp?: boolean, resonance: number },
    /** 0 - 127, default 0x40 (50%) */
    pulseWidth?: number
};

const noise = (from: Key, to = from, filter?: Sweep): Wave => ({ wave: "noise", key: [from, to], filter });
const tone = (wave: Waveform, from: Key, to = from): Wave => ({ wave, key: [from, to] });

// NB: Keys are MIDI note numbers, hz() above converts if you'd rather think in frequency. Noise "key"
// is its brightness: roughly 48 is ~1kHz centroid, 60 ~2kHz, 72 ~3kHz, 84 ~4.5kHz, 96 ~6.5kHz, and
// it saturates around 107 as the frequency register tops out.
//
// The first five were fitted by measurement, not by ear, against reference recordings (band energy per
// time window, and the envelope). They share the shape of the references: a bright noise burst,
// a tonal body that peaks 30-60ms in, then noise. Patches ending in a hard cut use decay 0 with
// sustain setting the tail level, since a decay slower than release stalls the note off by up to
// ~33ms (the ADSR bug again), whereas the decaying ones only get a late, inaudible cut.
export const patches = {
    kursh: {
        end: 200, decay: 0, sustain: 127,
        segments: [
            { ms: [0, 10], step: 1, waves: [{ wave: "noise", key: [62, 62] }] },
            { ms: [10, 200], step: 2, waves: [{ wave: "noise", key: [56, 56] }, { wave: "triangle", key: [65, 65] }] }
        ]
    },
    punch: {
        end: 200, decay: 0, sustain: 95,
        segments: [
            { ms: [0, 8], step: 1, waves: [{ wave: "noise", key: [78, 78] }] },
            { ms: [8, 14], step: 2, waves: [{ wave: "noise", key: [76, 76] }, { wave: "pulse", key: [52, 45] }] },
            { ms: [14, 64], step: 1, waves: [{ wave: "pulse", key: [52, 45] }] },
            { ms: [64, 200], step: 3, waves: [{ wave: "noise", key: [76, 84] }] }
        ]
    },
    tooch: {
        end: 160, decay: 0, sustain: 111,
        segments: [
            { ms: [0, 10], step: 1, waves: [{ wave: "noise", key: [84, 84] }] },
            { ms: [10, 30], step: 2, waves: [{ wave: "noise", key: [92, 92] }, { wave: "noise", key: [92, 92] }, { wave: "pulse", key: [67, 55] }] },
            { ms: [30, 60], step: 1, waves: [{ wave: "pulse", key: [67, 55] }] },
            { ms: [60, 160], step: 3, waves: [{ wave: "noise", key: [83, 83] }] }
        ]
    },
    toosh: {
        end: 255, decay: 64, sustain: 8,
        segments: [
            { ms: [0, 10], step: 1, waves: [{ wave: "noise", key: [84, 84] }] },
            { ms: [10, 24], step: 2, waves: [{ wave: "noise", key: [98, 98] }, { wave: "noise", key: [98, 98] }, { wave: "triangle", key: [56, 48] }] },
            { ms: [24, 63], step: 1, waves: [{ wave: "triangle", key: [56, 48] }] },
            { ms: [63, 285], step: 3, waves: [{ wave: "noise", key: [78, 64] }] }
        ]
    },
    tursh: {
        end: 110, decay: 64, sustain: 24,
        segments: [
            { ms: [0, 8], step: 1, waves: [{ wave: "noise", key: [88, 88] }] },
            { ms: [8, 24], step: 2, waves: [{ wave: "noise", key: [96, 96] }, { wave: "noise", key: [96, 96] }, { wave: "noise", key: [96, 96] }, { wave: "noise", key: [96, 96] }, { wave: "pulse", key: [52, 55] }] },
            { ms: [24, 60], step: 1, waves: [{ wave: "pulse", key: [52, 55] }] },
            { ms: [60, 135], step: 3, waves: [{ wave: "noise", key: [93, 93] }] }
        ]
    },
    // NB: Earlier hand-tuned patch: pulse click and body, then a band pass swept noise tail
    punchy: {
        end: 190, decay: 0x28, sustain: 0,
        filter: { bp: true, resonance: 80 },
        segments: [
            { ms: [0, 2], waves: [tone("pulse", 72)] },
            { ms: [2, 14], step: 1, waves: [tone("pulse", 61, 55)] },
            { ms: [14, 30], step: 2, waves: [noise(76), noise(76), tone("pulse", 55)] },
            { ms: [30, 60], step: 3, waves: [noise(76, 70)] },
            { ms: [60, 180], step: 3, waves: [noise(70, 62, [60, 30])] }
        ]
    }
} satisfies Record<string, Patch>;

type PatchName = keyof typeof patches;

// NB: Other arguments (the file, --watch) belong to `sidi render` (src/render.ts), so don't be strict about them
const { patch: selected } = yargs(hideBin(process.argv))
    .option("patch", { type: "string", choices: Object.keys(patches) as PatchName[], default: "tooch" satisfies PatchName, describe: "Which snare patch to render" })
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

const waveformEvents = [
    ["pulse", PulseEvent],
    ["triangle", TriangleEvent],
    ["saw", SawEvent],
    ["noise", NoiseEvent]
] as const;

const lerp = (range: [number, number], t: number) => range[0] + (range[1] - range[0]) * t;

export const snare = (patch: Patch) => {

    const steps: Step[] = [];
    const at = (ms: number, events: (delta: number) => Event[]) => steps.push({ ms, events });

    // NB: Only what changed since the previous step is sent. ResetEvent (below) puts the oscillator
    // in a known state at the start of every hit, so that's what the first step is compared against.
    // Control register changes within a tick are batched and flushed together, so waveform swaps never
    // expose an all-zero waveform to the chip.
    const waveforms = { pulse: false, triangle: false, saw: false, noise: false };
    let filtered = false;
    let bendAmount = 0;
    let cutoff: number | undefined;

    const usesPulse = patch.segments.some(({ waves }) => waves.some(({ wave }) => [wave].flat().includes("pulse")));

    if (usesPulse)
        at(0, () => [new PulseWidthEvent(0, 0, patch.pulseWidth ?? 0x40)]);

    for (const { ms: [from, to], step = 1, waves } of patch.segments)
    {
        for (let ms = from, i = 0; ms < to; ms += step, i++)
        {
            const t = (ms - from) / (to - from);
            const { wave, key, filter } = waves[i % waves.length];

            const events: Event[] = [];

            if (filter)
            {
                const value = Math.round(lerp(filter, t));

                if (value !== cutoff)
                    events.push(new FilterCutoffEvent(0, cutoff = value));
            }

            if (!!filter !== filtered)
                events.push(new FilterEnableEvent(0, 0, filtered = !!filter));

            const amount = bend(lerp(key, t));

            if (amount !== bendAmount)
                events.push(new PitchWheelEvent().amount(bendAmount = amount));

            const wanted = [wave].flat();

            for (const [waveform, EventType] of waveformEvents)
            {
                const on = wanted.includes(waveform);

                if (on !== waveforms[waveform])
                    events.push(new EventType(0, 0, waveforms[waveform] = on));
            }

            if (events.length)
                at(ms, delta => first(delta, events));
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

const patch: Patch = patches[selected as PatchName];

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
