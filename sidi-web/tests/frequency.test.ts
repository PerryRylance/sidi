import { beforeAll, describe, expect, test } from "vitest";
import createSIDModule from "../compiled/libresidfp";
import { NoteOnEvent, ControllerEvent, PitchWheelEvent } from "@perry-rylance/midi";
import MidiInterpreter from "../src/MidiInterpreter";
import ContinuousController from "../src/ContinuousController";
import { FrequencyEventsFactory } from "../src/Grammar";
import mockSID from "./support/mockSid";

// Covers direct 16-bit frequency control: three CCs carrying bits 0-6, 7-13 and 14-15 of the
// oscillator's frequency register, committed to the chip as one lo/hi pair by flush(). Mirrors
// sidi-vst's Tests/FrequencyInterpretationTests.cpp - the two must interpret these identically.

const { FrequencyLow, FrequencyMid, FrequencyHigh, Reset } = ContinuousController;

let module: any;

beforeAll(async () => {
    module = await createSIDModule({});
});

function create(): { sid: any, interpreter: MidiInterpreter } {
    const sid = mockSID(new module.SID());
    const interpreter = new MidiInterpreter(sid);
    sid.writeLog.length = 0;

    return { sid, interpreter };
}

function controllerEvent(channel: number, controller: number, value: number): ControllerEvent {
    const event = new ControllerEvent(0, channel);
    event.controller = controller;
    event.value = value;
    return event;
}

function frequencyEvents(channel: number, registerValue: number): ControllerEvent[] {
    return [
        controllerEvent(channel, FrequencyLow, registerValue & 0x7F),
        controllerEvent(channel, FrequencyMid, (registerValue >> 7) & 0x7F),
        controllerEvent(channel, FrequencyHigh, (registerValue >> 14) & 0x03),
    ];
}

function noteOn(channel: number, key: number): NoteOnEvent {
    const event = new NoteOnEvent(0, channel);
    event.key = key;
    return event;
}

function pitchWheel(channel: number, amount: number): PitchWheelEvent {
    const event = new PitchWheelEvent(0, channel);
    event.amount = amount;
    return event;
}

function frequencyWrites(sid: any, channel: number): Array<{ offset: number, value: number }> {
    const address = channel * 7;
    return sid.writeLog.filter((w: { offset: number }) => w.offset === address || w.offset === address + 1);
}

function readFrequency(sid: any, channel: number): number {
    const address = channel * 7;
    return sid.read(address) | (sid.read(address + 1) << 8);
}

test('the frequency controllers are 20, 21 and 22', () => {
    expect(FrequencyLow).toBe(20);
    expect(FrequencyMid).toBe(21);
    expect(FrequencyHigh).toBe(22);
});

describe.each([0, 1, 2])('with midi channel %i', (channel) => {

    const address = channel * 7;

    test.each([
        0x0000, 0x0001, 0x007F, 0x0080, 0x00FF, 0x0100, 0x3FFF, 0x4000, 0x8080, 0x1234, 0xABCD, 0xFFFE, 0xFFFF,
    ])('register value %i reaches the chip bit for bit', (registerValue) => {
        const { sid, interpreter } = create();

        for (const event of frequencyEvents(channel, registerValue))
            interpreter.process(event);

        interpreter.flush();

        expect(sid.read(address)).toBe(registerValue & 0xFF);
        expect(sid.read(address + 1)).toBe(registerValue >> 8);
    });

    test('nothing is written until flush, which then writes the low and high bytes once each', () => {
        const { sid, interpreter } = create();

        for (const event of frequencyEvents(channel, 0xABCD))
            interpreter.process(event);

        expect(frequencyWrites(sid, channel)).toEqual([]);

        interpreter.flush();

        expect(frequencyWrites(sid, channel)).toEqual([
            { offset: address, value: 0xCD },
            { offset: address + 1, value: 0xAB },
        ]);

        interpreter.flush();

        expect(frequencyWrites(sid, channel)).toHaveLength(2);
    });

    test.each([
        [[0, 1, 2]], [[0, 2, 1]], [[1, 0, 2]], [[1, 2, 0]], [[2, 0, 1]], [[2, 1, 0]],
    ])('the three controllers can arrive in any order (%j)', (order) => {
        const { sid, interpreter } = create();
        const events = frequencyEvents(channel, 0xABCD);

        for (const index of order)
            interpreter.process(events[index]);

        interpreter.flush();

        expect(readFrequency(sid, channel)).toBe(0xABCD);
    });

    test('only the two lowest bits of the high controller are used', () => {
        const { sid, interpreter } = create();

        interpreter.process(controllerEvent(channel, FrequencyHigh, 0x7E));
        interpreter.flush();

        expect(readFrequency(sid, channel)).toBe(0x8000);
    });

    test('a controller that is not sent keeps the bits it had', () => {
        const { sid, interpreter } = create();

        for (const event of frequencyEvents(channel, 0xABCD))
            interpreter.process(event);

        interpreter.flush();

        interpreter.process(controllerEvent(channel, FrequencyLow, 0x00));
        interpreter.flush();

        expect(readFrequency(sid, channel)).toBe(0xAB80);
    });

    test('a frequency after a note on in the same tick wins', () => {
        const { sid, interpreter } = create();

        interpreter.process(noteOn(channel, 60));

        for (const event of frequencyEvents(channel, 0xABCD))
            interpreter.process(event);

        interpreter.flush();

        expect(readFrequency(sid, channel)).toBe(0xABCD);
    });

    test('a frequency before a note on in the same tick wins too', () => {
        const { sid, interpreter } = create();

        for (const event of frequencyEvents(channel, 0xABCD))
            interpreter.process(event);

        interpreter.process(noteOn(channel, 60));
        interpreter.flush();

        expect(readFrequency(sid, channel)).toBe(0xABCD);
    });

    test('a frequency wins over a pitch wheel in the same tick, whichever comes first', () => {
        for (const wheelFirst of [true, false])
        {
            const { sid, interpreter } = create();

            interpreter.process(noteOn(channel, 60));
            interpreter.flush();

            if (wheelFirst)
                interpreter.process(pitchWheel(channel, 1.0));

            for (const event of frequencyEvents(channel, 0xABCD))
                interpreter.process(event);

            if (!wheelFirst)
                interpreter.process(pitchWheel(channel, 1.0));

            interpreter.flush();

            expect(readFrequency(sid, channel)).toBe(0xABCD);
        }
    });

    test('a note on in a later tick overrides the frequency', () => {
        const { sid, interpreter } = create();

        for (const event of frequencyEvents(channel, 0xABCD))
            interpreter.process(event);

        interpreter.flush();

        interpreter.process(noteOn(channel, 60));
        interpreter.flush();

        expect(readFrequency(sid, channel)).toBe(0x1167);
    });

    test('a pitch wheel in a later tick overrides the frequency', () => {
        const { sid, interpreter } = create();

        interpreter.process(noteOn(channel, 60));

        for (const event of frequencyEvents(channel, 0xABCD))
            interpreter.process(event);

        interpreter.flush();

        interpreter.process(pitchWheel(channel, 1.0));
        interpreter.flush();

        // NB: C4 bent up the default 2 semitones, as the pitch bend tests in interpreter.test.ts have it
        expect(readFrequency(sid, channel)).toBe(0x1389);
    });

    test('a controller sent alone after a note replaces its own bits of the note\'s frequency', () => {
        const { sid, interpreter } = create();

        interpreter.process(noteOn(channel, 60));
        interpreter.flush();

        interpreter.process(controllerEvent(channel, FrequencyLow, 0x00));
        interpreter.flush();

        expect(readFrequency(sid, channel)).toBe(0x1100);
    });

    test('a controller sent alone in the same tick as a note does the same, whichever comes first', () => {
        for (const controllerFirst of [true, false])
        {
            const { sid, interpreter } = create();

            if (controllerFirst)
                interpreter.process(controllerEvent(channel, FrequencyLow, 0x00));

            interpreter.process(noteOn(channel, 60));

            if (!controllerFirst)
                interpreter.process(controllerEvent(channel, FrequencyLow, 0x00));

            interpreter.flush();

            expect(readFrequency(sid, channel)).toBe(0x1100);
        }
    });

    test('a frequency reaches no other oscillator', () => {
        const { sid, interpreter } = create();

        for (const event of frequencyEvents(channel, 0xABCD))
            interpreter.process(event);

        interpreter.flush();

        for (const other of [0, 1, 2].filter(c => c !== channel))
            expect(frequencyWrites(sid, other)).toEqual([]);
    });

    test('a reset in the same tick does not drop the frequency, whichever comes first', () => {
        for (const resetFirst of [true, false])
        {
            const { sid, interpreter } = create();

            if (resetFirst)
                interpreter.process(controllerEvent(channel, Reset, 0));

            for (const event of frequencyEvents(channel, 0xABCD))
                interpreter.process(event);

            if (!resetFirst)
                interpreter.process(controllerEvent(channel, Reset, 0));

            interpreter.flush();

            expect(readFrequency(sid, channel)).toBe(0xABCD);
        }
    });

    test('a reset in a later tick leaves the frequency of an oscillator with no note alone', () => {
        const { sid, interpreter } = create();

        for (const event of frequencyEvents(channel, 0xABCD))
            interpreter.process(event);

        interpreter.flush();

        interpreter.process(controllerEvent(channel, Reset, 0));
        interpreter.flush();

        expect(readFrequency(sid, channel)).toBe(0xABCD);
    });

    test.each([0x0000, 0x00FF, 0x0100, 0x8080, 0xFFFF])('the factory\'s events for %i round trip', (registerValue) => {
        const { sid, interpreter } = create();

        for (const event of FrequencyEventsFactory.create(channel, registerValue))
            interpreter.process(event);

        interpreter.flush();

        expect(readFrequency(sid, channel)).toBe(registerValue);
    });

    test('the factory\'s events for a midi pitch give the frequency a note on of that pitch does', () => {
        for (const key of [21, 60, 106, 127])
        {
            const fromNote = create();
            fromNote.interpreter.process(noteOn(channel, key));
            fromNote.interpreter.flush();

            const fromFactory = create();

            for (const event of FrequencyEventsFactory.createFromMidiPitch(channel, key))
                fromFactory.interpreter.process(event);

            fromFactory.interpreter.flush();

            expect(readFrequency(fromFactory.sid, channel)).toBe(readFrequency(fromNote.sid, channel));
        }
    });

});

test('frequency controllers on a channel with no oscillator are ignored', () => {
    const { sid, interpreter } = create();

    for (const event of frequencyEvents(3, 0xABCD))
        interpreter.process(event);

    interpreter.flush();

    expect(sid.writeLog).toEqual([]);
});
