import { beforeAll, describe, expect, test } from "vitest";
import { ControllerEvent, EndOfTrackEvent, Event, File, NoteOffEvent, NoteOnEvent, SetTempoEvent, Track } from "@perry-rylance/midi";
import createSIDModule from "../compiled/libresidfp";
import Processor from "../src/Processor";
import SidChipAdapter from "../src/SidChipAdapter";
import ContinuousController from "../src/ContinuousController";

const { Attack, Decay, Sustain, Release, AdsrWorkaroundGlobal, AdsrWorkaroundChannel } = ContinuousController;

// Covers what the ADSR workaround is for, measured on the real chip rather than by the registers written
// (see adsrWorkaroundInterpreter.test.ts and adsrWorkaroundScheduling.test.ts for those): a note that
// re-triggers a voice must start its attack on the note on, not up to ~33ms later.
//
// The SID's envelope steps whenever a 15-bit rate counter reaches the period of the rate in force, and
// that counter is never reset. Going from a slow rate (a long decay or release, so a long period) to a
// fast one (attack 0, period 9) usually finds the counter already past the new period, so it has to run
// all the way round - 32768 cycles, 33.3ms on PAL - before the envelope moves at all. Nothing written at
// the note on can avoid that; the voice has to be put on a fast rate, gate off, around 40ms beforehand
// (the "hard restart"), which is what's asserted here.
//
// The shape is the bass/kick line this was found on: 175bpm at 480ppqn, a note every two beats (686ms)
// on the third voice - the one whose envelope the chip lets us read back, at $1C - each ending on the
// very tick the next begins, sustain 0, and a decay long enough to still be ringing at the next note.
const sampleRate = 44100;
const ticksPerQuarterNote = 480;
const bpm = 175;
const channel = 2;
const notePeriodTicks = ticksPerQuarterNote * 2;
const envelopeRegister = 0x1C;

// NB: 11 samples is a quarter of a millisecond, the resolution the envelope is read at
const stepSamples = 11;
const stepMs = stepSamples / sampleRate * 1000;

const msPerTick = 60000 / bpm / ticksPerQuarterNote;

// NB: A 4-bit register value as the 7-bit CC value that MidiInterpreter maps back onto it
const nibble = (value: number) => Math.round(value / 15 * 127);

function controller(delta: number, controller: number, value: number, eventChannel: number = channel): ControllerEvent
{
    const event = new ControllerEvent(delta, eventChannel);
    event.controller = controller;
    event.value = value;
    return event;
}

function noteOn(delta: number, eventChannel: number = channel): NoteOnEvent
{
    const event = new NoteOnEvent(delta, eventChannel);
    event.key = 36;
    event.velocity = 127;
    return event;
}

function noteOff(delta: number, eventChannel: number = channel): NoteOffEvent
{
    const event = new NoteOffEvent(delta, eventChannel);
    event.key = 36;
    return event;
}

interface Note
{
    /** Ticks from this note on to its note off. The next note on always comes notePeriodTicks after this one. */
    lengthTicks: number;

    /** Decay (0-15) set on the tick of this note on, ahead of it. Left alone if omitted. */
    decay?: number;
}

function song(notes: Note[], options: { workaround?: boolean, release?: number } = {}): File
{
    const file = new File();
    file.resolution.ticksPerQuarterNote = ticksPerQuarterNote;

    const tempo = new SetTempoEvent();
    tempo.bpm = bpm;

    const events: Event[] = [
        tempo,
        controller(0, AdsrWorkaroundGlobal, options.workaround === false ? 0 : 127),
        controller(0, AdsrWorkaroundChannel, options.workaround === false ? 0 : 127),
        controller(0, Attack, 0),
        controller(0, Sustain, 0),
        controller(0, Release, nibble(options.release ?? 0)),
    ];

    let rest = 0;

    for (const note of notes)
    {
        if (note.decay !== undefined)
        {
            events.push(controller(rest, Decay, nibble(note.decay)));
            rest = 0;
        }

        events.push(noteOn(rest), noteOff(note.lengthTicks));
        rest = notePeriodTicks - note.lengthTicks;
    }

    events.push(new EndOfTrackEvent(rest));

    const track = new Track();
    track.events.push(...events);
    file.tracks.push(track);

    return file;
}

describe("ADSR workaround on re-triggered notes", () =>
{
    let module: any;

    beforeAll(async () =>
    {
        module = await createSIDModule({});
    });

    // NB: The third voice's envelope, 0-255, read every stepSamples for the whole of the file
    function renderEnvelope(file: File): number[]
    {
        const sid = new SidChipAdapter(new module.SID());
        const processor = new Processor(sid, file, sampleRate);
        const buffer = new Int16Array(stepSamples);
        const envelope: number[] = [];

        while (processor.process(buffer))
            envelope.push(sid.read(envelopeRegister));

        return envelope;
    }

    // NB: The step in which the note on of note `index` falls. The envelope read at that step (after
    // its stepSamples have been clocked) has seen it; the one before hasn't.
    const noteOnStep = (index: number) => Math.floor(Math.round(index * notePeriodTicks * msPerTick / 1000 * sampleRate) / stepSamples);

    // NB: How long after its note on a note's envelope takes to get to the top. The chip's fastest attack
    // (0) is nominally 2ms.
    function attackDelayMs(envelope: number[], index: number): number
    {
        const start = noteOnStep(index);
        let step = start;

        while (step < envelope.length && envelope[step] < 250)
            step++;

        return (step - start) * stepMs;
    }

    const levelJustBefore = (envelope: number[], index: number) => envelope[noteOnStep(index) - 1];

    describe.each([6, 7, 8, 9, 10, 11, 12, 13])("with a decay of %i", (decay) =>
    {
        const notes: Note[] = [{ lengthTicks: notePeriodTicks, decay }, ...Array(4).fill({ lengthTicks: notePeriodTicks })];

        test("a note that ends on the tick the next begins doesn't delay the next note's attack", () =>
        {
            const envelope = renderEnvelope(song(notes));

            for (let index = 1; index < notes.length; index++)
                expect(attackDelayMs(envelope, index), `note ${index + 1}`).toBeLessThanOrEqual(5);
        });

        test("the previous note has been silenced by the time the next begins", () =>
        {
            const envelope = renderEnvelope(song(notes));

            for (let index = 1; index < notes.length; index++)
                expect(levelJustBefore(envelope, index), `note ${index + 1}`).toBe(0);
        });
    });

    test("every attack lands on its note on while the decay climbs from note to note, as in the song this was found on", () =>
    {
        const decays = [6, 6, 7, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
        const envelope = renderEnvelope(song(decays.map((decay) => ({ lengthTicks: notePeriodTicks, decay }))));

        const delays = decays.map((_decay, index) => attackDelayMs(envelope, index));
        const levels = decays.slice(1).map((_decay, index) => levelJustBefore(envelope, index + 1));

        expect(Math.max(...delays)).toBeLessThanOrEqual(5);
        expect(Math.max(...levels)).toBe(0);
    });

    test.each([
        { release: 10, gapMs: 34 },
        { release: 10, gapMs: 86 },
        { release: 13, gapMs: 34 },
        { release: 13, gapMs: 86 },
        { release: 13, gapMs: 343 },
    ])("a slow release ($release) doesn't delay the next note's attack, even with the gate already off for $gapMs ms", ({ release, gapMs }) =>
    {
        // NB: A gap between notes only avoids the delay by itself if the release is fast. On a slow one the
        // rate counter is still on a long period however long the gate has been off.
        const lengthTicks = notePeriodTicks - Math.round(gapMs / msPerTick);
        const notes: Note[] = [{ lengthTicks, decay: 10 }, ...Array(4).fill({ lengthTicks })];
        const envelope = renderEnvelope(song(notes, { release }));

        for (let index = 1; index < notes.length; index++)
        {
            expect(attackDelayMs(envelope, index), `note ${index + 1}`).toBeLessThanOrEqual(5);
            expect(levelJustBefore(envelope, index), `note ${index + 1}`).toBe(0);
        }
    });

    test("the previous note is left to ring until 40ms before the next", () =>
    {
        const notes: Note[] = [{ lengthTicks: notePeriodTicks, decay: 13 }, ...Array(3).fill({ lengthTicks: notePeriodTicks })];
        const envelope = renderEnvelope(song(notes));

        // NB: A decay of 13 takes 9 seconds, so 41ms before the next note the first is still most of the
        // way up - and has to still be falling at its own rate, not on its way to silence
        for (let index = 1; index < notes.length; index++)
        {
            const before = noteOnStep(index) - Math.ceil(41 / stepMs);

            expect(envelope[before], `note ${index + 1}`).toBeGreaterThan(150);
            expect(envelope[before - Math.ceil(100 / stepMs)] - envelope[before], `note ${index + 1}`).toBeLessThan(10);
        }
    });

    test("a voice without the workaround is left exactly as it was", () =>
    {
        // NB: Pins the chip's own behaviour, so the tests above can't pass by the delay having gone away
        // for some other reason (eg. a change of chip model or clock)
        const notes: Note[] = [{ lengthTicks: notePeriodTicks, decay: 10 }, ...Array(4).fill({ lengthTicks: notePeriodTicks })];
        const envelope = renderEnvelope(song(notes, { workaround: false }));

        for (let index = 1; index < notes.length; index++)
        {
            expect(attackDelayMs(envelope, index), `note ${index + 1}`).toBeGreaterThan(20);
            expect(levelJustBefore(envelope, index), `note ${index + 1}`).toBeGreaterThan(0);
        }
    });
});
