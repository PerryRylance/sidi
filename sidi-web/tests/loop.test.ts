import { describe, expect, test } from "vitest";
import { File, Track, SetTempoEvent, EndOfTrackEvent, NoteOnEvent, NoteOffEvent } from "@perry-rylance/midi";
import Processor from "../src/Processor";
import SidChipAdapter from "../src/SidChipAdapter";
import FakeSid from "./support/FakeSid";

// Covers what Processor.process() plays when it's asked to loop - the whole file, or from a point
// part way through it (`{ from }`, in ticks) to the end.
//
// As in adsrWorkaroundScheduling.test.ts, ticksPerQuarterNote and bpm are chosen so that 1 MIDI tick
// is exactly 1 sample at 44100, so deltas, loop points and sample positions are all the same numbers.
const sampleRate = 44100;
const ticksPerQuarterNote = 441;
const bpm = 6000;

function note(delta: number, channel: number): NoteOnEvent {
    const event = new NoteOnEvent(delta, channel);
    event.key = 60;
    return event;
}

function off(delta: number, channel: number): NoteOffEvent {
    const event = new NoteOffEvent(delta, channel);
    event.key = 60;
    return event;
}

// NB: 4000 ticks long. Voice 0 plays from 0 to 1000, voice 1 from 2000 to 3000 - a voice apiece, so
// which note is which can be read straight off the register written to.
function createFile(): File {
    const file = new File();
    file.resolution.ticksPerQuarterNote = ticksPerQuarterNote;

    const track = new Track();
    file.tracks.push(track);

    const tempo = new SetTempoEvent();
    tempo.bpm = bpm;

    track.events.push(tempo, note(0, 0), off(1000, 0), note(1000, 1), off(1000, 1), new EndOfTrackEvent(1000));

    return file;
}

function createProcessor(file: File = createFile()): { processor: Processor, sid: FakeSid } {
    const sid = new FakeSid();
    const processor = new Processor(new SidChipAdapter(sid as any), file, sampleRate);

    return { processor, sid };
}

// NB: Every time a voice's gate went from off to on, as [sample, voice]
function noteOns(sid: FakeSid): number[][] {
    const gated = [false, false, false];
    const result: number[][] = [];

    for (const write of sid.timedWriteLog)
    {
        const voice = (write.offset - 4) / 7;

        if (![0, 1, 2].includes(voice))
            continue;

        const gate = (write.value & 1) === 1;

        if (gate && !gated[voice])
            result.push([write.sample, voice]);

        gated[voice] = gate;
    }

    return result;
}

describe('looping', () => {

    test('without loop, the file plays once and then there is nothing more', () => {
        const { processor, sid } = createProcessor();

        expect(processor.process(new Int16Array(10000), 10000)).toBe(4000);
        expect(processor.process(new Int16Array(10000), 10000)).toBe(0);
        expect(noteOns(sid)).toEqual([[0, 0], [2000, 1]]);
    });

    test('with loop true, the whole file comes round again', () => {
        const { processor, sid } = createProcessor();

        expect(processor.process(new Int16Array(9500), 9500, true)).toBe(9500);
        expect(noteOns(sid)).toEqual([[0, 0], [2000, 1], [4000, 0], [6000, 1], [8000, 0]]);
    });

    test('with a from of 0, the whole file comes round again', () => {
        const { processor, sid } = createProcessor();

        expect(processor.process(new Int16Array(9500), 9500, { from: 0 })).toBe(9500);
        expect(noteOns(sid)).toEqual([[0, 0], [2000, 1], [4000, 0], [6000, 1], [8000, 0]]);
    });

    test('with a from, the file plays through once and then repeats from there to the end', () => {
        const { processor, sid } = createProcessor();

        // An event on the loop point itself is part of the loop
        expect(processor.process(new Int16Array(10000), 10000, { from: 2000 })).toBe(10000);
        expect(noteOns(sid)).toEqual([[0, 0], [2000, 1], [4000, 1], [6000, 1], [8000, 1]]);
    });

    test('a from between events keeps the time from there to the first event after it', () => {
        const { processor, sid } = createProcessor();

        // 2500 ticks a pass, the note on 500 into each
        processor.process(new Int16Array(10000), 10000, { from: 1500 });

        expect(noteOns(sid)).toEqual([[0, 0], [2000, 1], [4500, 1], [7000, 1], [9500, 1]]);
    });

    test('an event before from is not repeated', () => {
        const { processor, sid } = createProcessor();

        // 1999 ticks a pass, of a note off and nothing else
        expect(processor.process(new Int16Array(10000), 10000, { from: 2001 })).toBe(10000);
        expect(noteOns(sid)).toEqual([[0, 0], [2000, 1]]);
    });

    test('the loop is the same however the output is split into buffers', () => {
        const { processor, sid } = createProcessor();

        let written = 0;

        for (let call = 0; call < 100; call++)
            written += processor.process(new Int16Array(128), 128, { from: 1500 });

        expect(written).toBe(12800);
        expect(noteOns(sid)).toEqual([[0, 0], [2000, 1], [4500, 1], [7000, 1], [9500, 1], [12000, 1]]);
    });

    test.each([4000, 4001, 100000])('a from of %i, at or beyond the end, leaves nothing to loop and the file plays once', (from) => {
        const { processor, sid } = createProcessor();

        expect(processor.process(new Int16Array(10000), 10000, { from })).toBe(4000);
        expect(processor.process(new Int16Array(10000), 10000, { from })).toBe(0);
        expect(noteOns(sid)).toEqual([[0, 0], [2000, 1]]);
    });

    test.each([-1, NaN, Infinity])('a from of %d is refused', (from) => {
        const { processor } = createProcessor();

        expect(() => processor.process(new Int16Array(100), 100, { from })).toThrow(RangeError);
    });

});
