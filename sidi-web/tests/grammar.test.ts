import { describe, test, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ControllerEvent } from "@perry-rylance/midi";

import { FilterResonanceEvent, FrequencyEventsFactory, FrequencyHighEvent, FrequencyLowEvent, FrequencyMidEvent, PulseWidthEvent, ResetEvent } from "../src/Grammar";
import { Ntsc, Pal } from "../src/ClockFrequencyHz";

test("Grammar sets expected controller type", () => {

    const event = new FilterResonanceEvent();

    expect(event.controller).toEqualValue(71);

});

test("Grammar sets expected channel for oscillator", () => {

    const event = new PulseWidthEvent(0, 1, 0x40);

    expect(event.channel).toEqualValue(1);
    expect(event.value).toEqualValue(0x40);

});

test("Grammar sets expected controller type and a zero value for reset", () => {

    const event = new ResetEvent(0, 2);

    expect(event.controller).toEqualValue(121);
    expect(event.channel).toEqualValue(2);
    expect(event.value).toEqualValue(0);

});

describe("frequency events", () => {

    test.each([
        [FrequencyLowEvent, 20],
        [FrequencyMidEvent, 21],
        [FrequencyHighEvent, 22],
    ])("%o sets expected controller type, oscillator and value", (EventClass, controller) => {

        const event = new EventClass(5, 2, 0x03);

        expect(event.delta).toEqualValue(5);
        expect(event.controller).toEqualValue(controller);
        expect(event.channel).toEqualValue(2);
        expect(event.value).toEqualValue(0x03);

    });

    test.each([
        [0x0000, [0x00, 0x00, 0x00]],
        [0x007F, [0x7F, 0x00, 0x00]],
        [0x0080, [0x00, 0x01, 0x00]],
        [0x3FFF, [0x7F, 0x7F, 0x00]],
        [0x4000, [0x00, 0x00, 0x01]],
        [0xABCD, [0x4D, 0x57, 0x02]],
        [0xFFFF, [0x7F, 0x7F, 0x03]],
    ])("factory splits register value %i into low, mid and high controllers", (registerValue, values) => {

        const events = FrequencyEventsFactory.create(1, registerValue);

        expect(events).toHaveLength(3);
        expect(events.map(event => Number(event.controller))).toEqual([20, 21, 22]);
        expect(events.map(event => Number(event.value))).toEqual(values);

        for (const event of events)
        {
            expect(event.delta).toEqualValue(0);
            expect(event.channel).toEqualValue(1);
        }

    });

    test.each([
        [-1, 0],
        [-Infinity, 0],
        [NaN, 0],
        [1000.4, 1000],
        [1000.5, 1001],
        [65535.4, 65535],
        [65536, 65535],
        [Infinity, 65535],
    ])("factory rounds and clamps register value %d to %i", (registerValue, expected) => {

        expect(registerValueOf(FrequencyEventsFactory.create(0, registerValue))).toBe(expected);

    });

    // NB: As the grammar's other oscillator events do. Oscillator 3 isn't here because, at the time of
    // writing, they let it through (and the interpreter then ignores it).
    test.each([-1, 4, 1.5])("factory throws for oscillator %d", (oscillator) => {

        expect(() => FrequencyEventsFactory.create(oscillator, 0)).toThrow();
        expect(() => FrequencyEventsFactory.createFromHz(oscillator, 440)).toThrow();
        expect(() => FrequencyEventsFactory.createFromMidiPitch(oscillator, 69)).toThrow();

    });

    test.each([
        [440, Pal, 7493],
        [440, Ntsc, 7218],
        [440.05, Pal, 7493],
        [440.07, Pal, 7494],
        [0.03, Pal, 1],
        [0.02, Pal, 0],
        [0, Pal, 0],
        [-100, Pal, 0],
        [3848.5, Pal, 65534],
        [3848.6, Pal, 65535],
        [20000, Pal, 65535],
    ])("createFromHz finds the closest register value for %d Hz at clock %i", (hz, clock, expected) => {

        expect(registerValueOf(FrequencyEventsFactory.createFromHz(0, hz, clock))).toBe(expected);

    });

    test("createFromHz uses the PAL clock unless told otherwise", () => {

        expect(registerValueOf(FrequencyEventsFactory.createFromHz(0, 440))).toBe(7493);

    });

    test.each([
        [21, Pal, 0x01D4],
        [60, Pal, 0x1167],
        [69, Pal, 7493],
        [106, Pal, 0xF810],
        [107, Pal, 0xFFFF],
        [127, Pal, 0xFFFF],
        [69, Ntsc, 7218],
        [60.5, Pal, 4586],
        [69.01, Pal, 7497],
        [68.99, Pal, 7488],
        [-200, Pal, 0],
    ])("createFromMidiPitch finds the closest register value for pitch %d at clock %i", (pitch, clock, expected) => {

        expect(registerValueOf(FrequencyEventsFactory.createFromMidiPitch(0, pitch, clock))).toBe(expected);

    });

    test("createFromMidiPitch uses the PAL clock unless told otherwise", () => {

        expect(registerValueOf(FrequencyEventsFactory.createFromMidiPitch(0, 60))).toBe(0x1167);

    });

    test("fractional pitches a hundredth of a semitone apart give distinct register values", () => {

        const values = [60, 60.01, 60.02, 60.03].map(pitch => registerValueOf(FrequencyEventsFactory.createFromMidiPitch(0, pitch)));

        expect(new Set(values).size).toBe(4);
        expect([...values].sort((a, b) => a - b)).toEqual(values);

    });

    test("the grammar does not import the emulator", () => {

        for (const file of ["Grammar.ts", "Frequency.ts", "ClockFrequencyHz.ts"])
        {
            const imports = readFileSync(join(__dirname, "../src", file), "utf8").split("\n").filter(line => /^\s*(import|export)\b.*\bfrom\b/.test(line));

            for (const line of imports)
                expect(line).toMatch(/from "(@perry-rylance\/midi|\.\/ClockFrequencyHz|\.\/Frequency)";/);
        }

    });

});

function registerValueOf(events: readonly ControllerEvent[]): number
{
    const [low, mid, high] = events.map(event => Number(event.value));

    return low | (mid << 7) | (high << 14);
}
