import { beforeAll, describe, expect, test } from "vitest";
import createSIDModule from "../compiled/libresidfp";
import { NoteOnEvent, NoteOffEvent, ControllerEvent, PitchWheelEvent } from "@perry-rylance/midi";
import MidiInterpreter from "../src/MidiInterpreter";
import ContinuousController from "../src/ContinuousController";
import { Pal } from "../src/ClockFrequencyHz";
import mockSID from "./support/mockSid";

const { Reset, Attack, Decay, Sustain, Release, Tri, Saw, Pulse, Noise, Gate, Sync, Ring, Test, PulseWidth, FilterEnable, FilterCutoff, FilterResonance, FilterLowPass, MainVolume, AdsrWorkaroundGlobal, AdsrWorkaroundChannel } = ContinuousController;

// Covers CC 121 (Reset): restores one oscillator to its power-on defaults. Mirrors sidi-vst's
// ResetInterpretationTests.cpp. Chip-wide state (filter mode, cutoff, resonance, volume) and the
// gate are deliberately left alone, and the value is ignored completely - the spec says it should
// be zero, but we act on it regardless.
//
// NB: SidChipAdapter's power-on defaults, which callers seed the interpreter's shadow state with.
const defaultControlRegister = 0;
const defaultSustainRelease = 0xF0;
const defaultFilterModeVolume = 0xF;

let module: any;

beforeAll(async () => {
    module = await createSIDModule({});
});

const createInterpreter = () => {
    const sid = mockSID(new module.SID());
    const interpreter = new MidiInterpreter(sid, Pal, defaultControlRegister, defaultSustainRelease, defaultFilterModeVolume);

    return { sid, interpreter };
};

const cc = (channel: number, controller: number, value: number) => {
    const event = new ControllerEvent(0, channel);
    event.controller = controller;
    event.value = value;
    return event;
};

const noteOn = (channel: number, key: number) => {
    const event = new NoteOnEvent(0, channel);
    event.key = key;
    return event;
};

const noteOff = (channel: number, key: number) => {
    const event = new NoteOffEvent(0, channel);
    event.key = key;
    return event;
};

const pitchWheel = (channel: number, amount: number) => {
    const event = new PitchWheelEvent(0, channel);
    event.amount = amount;
    return event;
};

const controlRegisterWrites = (sid: any, channel: number) =>
    sid.writeLog.filter((write: any) => write.offset === channel * 7 + 4).map((write: any) => write.value);

// NB: Low/high frequency register bytes for a key at the default PAL clock, see the note pitch
// interpretation tests in interpreter.test.ts
const frequencyOf = (sid: any, channel: number) => [sid.read(channel * 7), sid.read(channel * 7 + 1)];
const middleC = [0x67, 0x11];

describe.each([0, 1, 2])('with midi channel %i', (channel) => {

    const otherChannels = [0, 1, 2].filter(other => other !== channel);

    describe('CC 121 reset', () => {

        test.each([0, 1, 63, 64, 127])('acts regardless of value %i', (value) => {

            const { sid, interpreter } = createInterpreter();

            interpreter.process(cc(channel, Tri, 127));
            interpreter.process(cc(channel, PulseWidth, 127));
            interpreter.flush();
            sid.writeLog.length = 0;

            interpreter.process(cc(channel, Reset, value));
            interpreter.flush();

            expect(sid.read(channel * 7 + 4)).toBe(0x00);
            expect(sid.read(channel * 7 + 2)).toBe(0x00);
            expect(sid.read(channel * 7 + 3)).toBe(0x00);

        });

        test('clears waveform, sync, ring and test bits', () => {

            const { sid, interpreter } = createInterpreter();

            for (const controller of [Tri, Saw, Pulse, Noise, Sync, Ring, Test])
                interpreter.process(cc(channel, controller, 127));

            interpreter.flush();
            expect(sid.read(channel * 7 + 4)).toBe(0xFE);

            interpreter.process(cc(channel, Reset, 0));
            interpreter.flush();

            expect(sid.read(channel * 7 + 4)).toBe(0x00);

        });

        test('defers the control register write until flush, then writes once', () => {

            const { sid, interpreter } = createInterpreter();

            interpreter.process(cc(channel, Noise, 127));
            interpreter.flush();
            sid.writeLog.length = 0;

            interpreter.process(cc(channel, Reset, 0));
            expect(controlRegisterWrites(sid, channel)).toEqual([]);

            interpreter.flush();
            expect(controlRegisterWrites(sid, channel)).toEqual([0x00]);

        });

        test('does not expose a transient empty waveform when followed by a new waveform in the same tick', () => {

            const { sid, interpreter } = createInterpreter();

            interpreter.process(cc(channel, Noise, 127));
            interpreter.flush();
            sid.writeLog.length = 0;

            interpreter.process(cc(channel, Reset, 0));
            interpreter.process(cc(channel, Tri, 127));
            interpreter.flush();

            expect(controlRegisterWrites(sid, channel)).toEqual([0x10]);

        });

        test('leaves the gate alone, so it cannot cut a sounding note', () => {

            const { sid, interpreter } = createInterpreter();

            interpreter.process(cc(channel, Noise, 127));
            interpreter.process(noteOn(channel, 60));
            sid.writeLog.length = 0;

            interpreter.process(cc(channel, Reset, 0));
            interpreter.flush();

            // NB: Gate (bit 0) stays high in every control register write, none of them drop it, even transiently
            expect(controlRegisterWrites(sid, channel)).toEqual([0x01]);

        });

        test('leaves the gate low if it was low', () => {

            const { sid, interpreter } = createInterpreter();

            interpreter.process(cc(channel, Tri, 127));
            interpreter.flush();
            interpreter.process(cc(channel, Reset, 0));
            interpreter.flush();

            expect(sid.read(channel * 7 + 4) & Gate).toBe(0);
            expect(sid.read(channel * 7 + 4) & 0x01).toBe(0);

        });

        test('a note off after a reset still releases the gate', () => {

            const { sid, interpreter } = createInterpreter();

            interpreter.process(noteOn(channel, 60));
            interpreter.process(cc(channel, Reset, 0));
            interpreter.flush();
            interpreter.process(noteOff(channel, 60));

            expect(sid.read(channel * 7 + 4) & 0x01).toBe(0);

        });

        test('restores envelope registers to power-on defaults', () => {

            const { sid, interpreter } = createInterpreter();

            for (const controller of [Attack, Decay, Sustain, Release])
                interpreter.process(cc(channel, controller, 127));

            interpreter.process(cc(channel, Reset, 0));

            expect(sid.read(channel * 7 + 5)).toBe(0x00);
            expect(sid.read(channel * 7 + 6)).toBe(defaultSustainRelease);

        });

        test('resets the envelope shadow state, not just the registers', () => {

            const { sid, interpreter } = createInterpreter();

            for (const controller of [Attack, Decay, Sustain, Release])
                interpreter.process(cc(channel, controller, 127));

            interpreter.process(cc(channel, Reset, 0));

            // NB: Each CC read-modify-writes its nibble against the shadow, so a stale shadow shows up here
            interpreter.process(cc(channel, Decay, 127));
            expect(sid.read(channel * 7 + 5)).toBe(0x0F);

            interpreter.process(cc(channel, Release, 127));
            expect(sid.read(channel * 7 + 6)).toBe(0xFF);

        });

        test('resets pulse width', () => {

            const { sid, interpreter } = createInterpreter();

            interpreter.process(cc(channel, PulseWidth, 127));
            expect(sid.read(channel * 7 + 3)).toBe(0x0F);

            interpreter.process(cc(channel, Reset, 0));

            expect(sid.read(channel * 7 + 2)).toBe(0x00);
            expect(sid.read(channel * 7 + 3)).toBe(0x00);

        });

        test("clears this oscillator's filter routing bit only", () => {

            const { sid, interpreter } = createInterpreter();

            for (const oscillator of [0, 1, 2])
                interpreter.process(cc(oscillator, FilterEnable, 127));

            interpreter.process(cc(0, FilterResonance, 127));
            sid.writeLog.length = 0;

            interpreter.process(cc(channel, Reset, 0));

            // NB: Resonance nibble (high) is chip-wide and survives, only this oscillator's routing bit drops
            expect(sid.read(0x17)).toBe(0xF0 | (0b111 & ~(1 << channel)));

        });

        test('leaves chip-wide filter and volume state untouched', () => {

            const { sid, interpreter } = createInterpreter();

            interpreter.process(cc(channel, FilterCutoff, 100));
            interpreter.process(cc(channel, FilterResonance, 100));
            interpreter.process(cc(channel, FilterLowPass, 127));
            interpreter.process(cc(channel, MainVolume, 64));
            sid.writeLog.length = 0;

            interpreter.process(cc(channel, Reset, 0));
            interpreter.flush();

            const written = new Set(sid.writeLog.map((write: any) => write.offset));

            expect(written.has(0x15)).toBe(false);
            expect(written.has(0x16)).toBe(false);
            expect(written.has(0x18)).toBe(false);

            // NB: The routing write to $17 is allowed, but must not disturb the resonance nibble
            for (const write of sid.writeLog.filter((write: any) => write.offset === 0x17))
                expect(write.value >> 4).toBe(Math.round(100 / 127 * 15));

        });

        test.each(otherChannels)('leaves oscillator %i untouched', (other) => {

            const { sid, interpreter } = createInterpreter();

            interpreter.process(cc(other, Tri, 127));
            interpreter.process(cc(other, PulseWidth, 127));
            interpreter.process(cc(other, Attack, 127));
            interpreter.process(noteOn(other, 60));
            interpreter.flush();

            sid.writeLog.length = 0;

            interpreter.process(cc(channel, Reset, 0));
            interpreter.flush();

            const touched = sid.writeLog.filter((write: any) => write.offset >= other * 7 && write.offset < other * 7 + 7);

            expect(touched).toEqual([]);

            // NB: Its shadow state too - a later nibble CC read-modify-writes against it
            interpreter.process(cc(other, Decay, 127));
            expect(sid.read(other * 7 + 5)).toBe(0xFF);

        });

        test('clears a pending ADSR hold and restores the default envelope in place of the priming values', () => {

            const { sid, interpreter } = createInterpreter();

            interpreter.process(cc(0, AdsrWorkaroundGlobal, 127));
            interpreter.process(cc(channel, AdsrWorkaroundChannel, 127));
            interpreter.process(noteOn(channel, 60));

            expect(interpreter.hasPendingAdsrRelease(channel)).toBe(true);
            expect(sid.read(channel * 7 + 6)).toBe(0xF0);

            interpreter.process(cc(channel, Reset, 0));

            expect(interpreter.hasPendingAdsrRelease(channel)).toBe(false);
            expect(sid.read(channel * 7 + 5)).toBe(0x00);
            expect(sid.read(channel * 7 + 6)).toBe(defaultSustainRelease);

        });

        test('does not disarm the ADSR workaround', () => {

            const { interpreter } = createInterpreter();

            interpreter.process(cc(0, AdsrWorkaroundGlobal, 127));
            interpreter.process(cc(channel, AdsrWorkaroundChannel, 127));
            interpreter.process(cc(channel, Reset, 0));

            expect(interpreter.isAdsrWorkaroundGlobalEnabled()).toBe(true);
            expect(interpreter.isAdsrWorkaroundEnabledForChannel(channel)).toBe(true);

        });

        test('centres pitch bend for the next note', () => {

            const { sid, interpreter } = createInterpreter();

            interpreter.process(pitchWheel(channel, 1));
            interpreter.process(cc(channel, Reset, 0));
            interpreter.process(noteOn(channel, 60));

            expect(frequencyOf(sid, channel)).toEqual(middleC);

        });

        test('centres pitch bend on a note that is already sounding', () => {

            const { sid, interpreter } = createInterpreter();

            interpreter.process(noteOn(channel, 60));
            interpreter.process(pitchWheel(channel, 1));
            expect(frequencyOf(sid, channel)).not.toEqual(middleC);

            interpreter.process(cc(channel, Reset, 0));

            expect(frequencyOf(sid, channel)).toEqual(middleC);

        });

        test('restores the default pitch bend range', () => {

            const { sid, interpreter } = createInterpreter();

            // NB: RPN 0 (pitch bend range) = 12 semitones
            interpreter.process(cc(channel, 101, 0));
            interpreter.process(cc(channel, 100, 0));
            interpreter.process(cc(channel, 6, 12));

            interpreter.process(cc(channel, Reset, 0));
            interpreter.process(noteOn(channel, 60));
            interpreter.process(pitchWheel(channel, 1));

            // NB: Default range is 2 semitones, so full bend is key 62 not 72
            const reference = mockSID(new module.SID());
            const referenceInterpreter = new MidiInterpreter(reference, Pal, defaultControlRegister, defaultSustainRelease, defaultFilterModeVolume);
            referenceInterpreter.process(noteOn(channel, 62));

            expect(frequencyOf(sid, channel)).toEqual(frequencyOf(reference, channel));

        });

        test('resets the RPN selection to null, so a stray data entry is ignored', () => {

            const { sid, interpreter } = createInterpreter();

            interpreter.process(cc(channel, 101, 0));
            interpreter.process(cc(channel, 100, 0));

            interpreter.process(cc(channel, Reset, 0));
            interpreter.process(cc(channel, 6, 12));

            interpreter.process(noteOn(channel, 60));
            interpreter.process(pitchWheel(channel, 1));

            const reference = mockSID(new module.SID());
            const referenceInterpreter = new MidiInterpreter(reference, Pal, defaultControlRegister, defaultSustainRelease, defaultFilterModeVolume);
            referenceInterpreter.process(noteOn(channel, 62));

            expect(frequencyOf(sid, channel)).toEqual(frequencyOf(reference, channel));

        });

    });

});

describe('CC 121 reset on a channel with no oscillator', () => {

    test('is ignored', () => {

        const { sid, interpreter } = createInterpreter();

        interpreter.process(cc(3, Reset, 0));
        interpreter.flush();

        expect(sid.writeLog).toEqual([]);

    });

});
