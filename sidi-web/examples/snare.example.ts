import { ChannelAftertouchEvent, Event, File, NoteOffEvent, NoteOnEvent, PitchBendRangeEventsFactory, PitchWheelEvent, Track } from "@perry-rylance/midi";
import { AdsrWorkaroundChannelEvent, AdsrWorkaroundGlobalEvent, DecayEvent, FilterBandPassEvent, FilterCutoffEvent, FilterEnableEvent, FilterHighPassEvent, FilterLowPassEvent, FilterResonanceEvent, NoiseEvent, PulseEvent, PulseWidthEvent, ReleaseEvent, SawEvent, SustainEvent, TriangleEvent } from "../src/Grammar";
import { channel, repeat } from "@perry-rylance/midi-macros";

const ppqn = 480;

// NB: At the default 120bpm a tick is 60000 / 120 / 480 ms
const msPerTick = 60000 / 120 / ppqn;

// NB: One voice, time-sliced (1 tick ~ 1ms at 120bpm) between sources, following the classic SID snares
// (GoatTracker manual: pulse+tri, then saw, then noise; SID-Wizard e-book: noise, pulse frames, noise):
//
//   1. Click  - pulse, a hard tonal crack on the transient (the envelope needs ~2ms to reach peak)
//   2. Body   - pulse dropping ~261Hz to ~185Hz, the loudest part, the shell of the drum
//   3. Weave  - noise with body slotted in 1 tick in 3, so the wires and shell overlap
//   4. Wires  - noise, pitch falling, unfiltered first for its mids, then through a resonant band
//               pass whose cutoff sweeps down - a darkening "tsss" tail
//
// Release is 0 on purpose. The SID's rate counter only recaptures a faster rate after it wraps (the
// ADSR bug), so a long release delays the next hit's attack by up to ~30ms. The tail is shaped with
// decay instead, which starts from the peak the ADSR workaround holds for the first 30ms.

const P = {
    noiseKey: 76, noiseKeyEnd: 62, filt: 1, hp: 0, bp: 1, lp: 0, res: 80,
    cutStart: 60, cutEnd: 30, bodyTop: 61, bodyBottom: 55, bodyEnd: 14, weaveEnd: 30,
    decay: 0x28, click: 'p', clickKey: 72, clickMs: 2, body: 'p', pw: 0x40, filtFrom: 60,
    wiresEnd: 180
};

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

const snare = () => {

    const steps: Step[] = [];
    const at = (ms: number, events: (delta: number) => Event[]) => steps.push({ ms, events });

    // NB: Control register changes are batched per tick and flushed together, so waveform swaps never
    // expose an all-zero waveform to the chip. First event in a tick takes the delta.
    const wave = (ms: number, w: { tri?: boolean, noise?: boolean, pulse?: boolean, saw?: boolean }, key: number, cutoff: number, filtered = false) =>
        at(ms, delta => [
            new FilterCutoffEvent(delta, cutoff),
            new FilterEnableEvent(0, 0, filtered),
            new PitchWheelEvent().amount(bend(key)),
            new PulseEvent(0, 0, !!w.pulse),
            new TriangleEvent(0, 0, !!w.tri),
            new SawEvent(0, 0, !!w.saw),
            new NoiseEvent(0, 0, !!w.noise)
        ]);

    const letters = (l: string) => ({ pulse: l.includes('p'), tri: l.includes('t'), saw: l.includes('s'), noise: l.includes('n') });

    // 1. Click
    at(0, delta => [
        new PulseWidthEvent(delta, 0, P.pw),
        new FilterCutoffEvent(0, 0x58),
        new FilterEnableEvent(0, 0, false),
        new PitchWheelEvent().amount(bend(P.clickKey)),
        new PulseEvent(0, 0, P.click.includes('p')),
        new TriangleEvent(0, 0, P.click.includes('t')),
        new SawEvent(0, 0, P.click.includes('s')),
        new NoiseEvent(0, 0, P.click.includes('n')),
        new NoteOnEvent().key(pitch)
    ]);

    // 2. Body
    const bodyTop = P.bodyTop, bodyBottom = P.bodyBottom; // NB: ~261Hz down to ~185Hz
    for (let ms = P.clickMs; ms < P.bodyEnd; ms += 1)
        wave(ms, letters(P.body), bodyTop - (bodyTop - bodyBottom) * ((ms - P.clickMs) / (P.bodyEnd - P.clickMs)), 0x58);


    // 3. Weave
    for (let ms = P.bodyEnd, i = 0; ms < P.weaveEnd; ms += 2, i++)
        wave(ms, i % 3 === 2 ? letters(P.body) : { noise: true }, i % 3 === 2 ? bodyBottom : P.noiseKey, P.cutStart);

    // 4. Wires
    for (let ms = P.weaveEnd; ms < P.wiresEnd; ms += 3)
    {
        const t = (ms - P.weaveEnd) / (P.wiresEnd - P.weaveEnd);
        wave(ms, { noise: true }, P.noiseKey + (P.noiseKeyEnd - P.noiseKey) * t, Math.round(P.cutStart + (P.cutEnd - P.cutStart) * t), !!P.filt && ms >= P.filtFrom);
    }

    at(P.wiresEnd + 10, delta => [new NoteOffEvent(delta).key(pitch)]);

    return schedule(steps, ppqn);

};

const file = new File()
    .tracks([
        new Track().events([
            new AdsrWorkaroundGlobalEvent(0, true),
            ...( [0, 1, 2].map(channel => new AdsrWorkaroundChannelEvent(0, channel, true)) )
        ]),
        new Track().events([
            new FilterLowPassEvent().enabled(!!P.lp),
            new FilterBandPassEvent().enabled(!!P.bp),
            new FilterHighPassEvent().enabled(!!P.hp),
            new FilterResonanceEvent().value(P.res),
            ...channel(2, [

                new SawEvent().enabled(false),
                ...PitchBendRangeEventsFactory.create(2, bendRange),
                new DecayEvent().value(P.decay),
                new SustainEvent().value(0),
                new ReleaseEvent().value(0),
                new FilterEnableEvent().enabled(true),

                ...repeat(8, snare())
            ])
        ])
    ]);

file.resolution.ticksPerQuarterNote = ppqn;

export default file;
