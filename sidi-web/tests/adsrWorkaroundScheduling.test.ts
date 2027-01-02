import { describe, expect, test } from "vitest";
import { File, Track, SetTempoEvent, EndOfTrackEvent, NoteOnEvent, NoteOffEvent, ControllerEvent } from "@perry-rylance/midi";
import Processor from "../src/Processor";
import SidChipAdapter from "../src/SidChipAdapter";
import ContinuousController from "../src/ContinuousController";
import FakeSid from "./support/FakeSid";

const { Attack, Decay, Sustain, Release, AdsrWorkaroundGlobal, AdsrWorkaroundChannel } = ContinuousController;

// Covers the sample-accurate scheduling of MidiInterpreter.releaseAdsrHold() calls in Processor -
// mirrors sidi-vst's AdsrWorkaroundEngineTests.cpp, adapted to this codebase's pull-based, one-
// event-at-a-time architecture instead of JUCE's fixed-size audio blocks. See
// adsrWorkaroundInterpreter.test.ts for the register-write-sequence contract this schedules against.
//
// Sample rate is fixed at 44100 throughout, with ticksPerQuarterNote/bpm chosen so that
// (1/ticksPerQuarterNote) * (60/bpm) * sampleRate == 1 - ie. 1 MIDI tick equals exactly 1 sample,
// so event deltas can be written directly as sample counts. ticksPerQuarterNote is capped at 32768
// by the MIDI format, hence 441 (paired with a fast 6000bpm) rather than sampleRate itself.
// holdSamples = round(0.030 * 44100) = 1323, matching sidi-vst's holdDurationMs.
const sampleRate = 44100;
const ticksPerQuarterNote = 441;
const bpm = 6000;
const holdSamples = 1323;

function createFile(): { file: File, track: Track } {
    const file = new File();
    file.resolution.ticksPerQuarterNote = ticksPerQuarterNote;

    const track = new Track();
    file.tracks.push(track);

    const tempo = new SetTempoEvent();
    tempo.bpm = bpm;
    track.events.push(tempo);

    return { file, track };
}

function controllerEvent(delta: number, channel: number, controller: number, value: number): ControllerEvent {
    const event = new ControllerEvent(delta, channel);
    event.controller = controller;
    event.value = value;
    return event;
}

// NB: Sets attack/decay/sustain/release CCs to 127 - each maps to nibble 0xF, giving a real
// attackDecay/sustainRelease of 0xFF/0xFF, unambiguously distinct from both the priming values
// (0x00/0xF0) and SidChipAdapter's own default (also 0xF0) - see adsrWorkaroundInterpreter.test.ts.
function pushMaxAdsrValues(track: Track, channel: number): void {
    for (const controller of [Attack, Decay, Sustain, Release])
        track.events.push(controllerEvent(0, channel, controller, 127));
}

function createProcessor(file: File): { processor: Processor, sid: FakeSid } {
    const sid = new FakeSid();
    const adapter = new SidChipAdapter(sid as any);
    sid.writeLog.length = 0; // NB: Discard SidChipAdapter's constructor-time power-on default writes.

    const processor = new Processor(adapter, file, sampleRate);
    return { processor, sid };
}

describe('ADSR workaround scheduling', () => {

    test('with the workaround never engaged, a long gap is clocked in a single call, no splitting', () => {
        const { file, track } = createFile();

        const noteOn = new NoteOnEvent(0, 0);
        noteOn.key = 60;
        track.events.push(noteOn);

        track.events.push(new EndOfTrackEvent(5000));

        const { processor, sid } = createProcessor(file);
        processor.process(new Int16Array(5000), 5000);

        expect(sid.clockLog).toEqual([5000]);
    });

    test('a note on that arms a hold splits clocking so the release fires at exactly holdSamples later', () => {
        const { file, track } = createFile();

        pushMaxAdsrValues(track, 0);
        track.events.push(controllerEvent(0, 0, AdsrWorkaroundGlobal, 127));
        track.events.push(controllerEvent(0, 0, AdsrWorkaroundChannel, 127));

        const noteOn = new NoteOnEvent(0, 0);
        noteOn.key = 60;
        track.events.push(noteOn);

        track.events.push(new EndOfTrackEvent(5000));

        const { processor, sid } = createProcessor(file);
        processor.process(new Int16Array(5000), 5000);

        expect(sid.clockLog).toEqual([holdSamples, 5000 - holdSamples]);

        const controlRegisterWrites = sid.writeLog
            .filter(w => w.offset === 4)
            .map(w => w.value);
        // NB: 0x21 = SidChipAdapter.DEFAULT_CONTROL_REGISTER (0x20, saw waveform) | GATE (0x01) -
        // Processor seeds MidiInterpreter with the adapter's real power-on defaults, not zero.
        expect(controlRegisterWrites).toEqual([0x00, 0x21]); // zeroed, then GATE alone raised - no TEST

        // NB: .slice(-2) - the Attack/Decay/Sustain/Release CCs pushed by pushMaxAdsrValues() also
        // write these offsets immediately (setting up the real values), ahead of the note on; only
        // the last two writes to each are the priming/restore pair this test actually cares about.
        const attackDecayWrites = sid.writeLog.filter(w => w.offset === 5).map(w => w.value).slice(-2);
        const sustainReleaseWrites = sid.writeLog.filter(w => w.offset === 6).map(w => w.value).slice(-2);
        expect(attackDecayWrites).toEqual([0x00, 0xFF]); // primed, then restored to the real value
        expect(sustainReleaseWrites).toEqual([0xF0, 0xFF]); // primed, then restored to the real value

        expect(sid.read(5)).toBe(0xFF);
        expect(sid.read(6)).toBe(0xFF);
    });

    test("a hold whose release falls past the current process() call's buffer boundary fires at the correct offset in a later call", () => {
        const { file, track } = createFile();

        track.events.push(controllerEvent(0, 0, AdsrWorkaroundGlobal, 127));
        track.events.push(controllerEvent(0, 0, AdsrWorkaroundChannel, 127));

        const noteOn = new NoteOnEvent(0, 0);
        noteOn.key = 60;
        track.events.push(noteOn);

        track.events.push(new EndOfTrackEvent(100000));

        const { processor, sid } = createProcessor(file);

        // releaseAt = notePos(0) + holdSamples = 1323, which is beyond this 1000-sample call.
        processor.process(new Int16Array(1000), 1000);

        expect(sid.clockLog).toEqual([1000]);
        expect(processor.getInterpreter().hasPendingAdsrRelease(0)).toBe(true);

        processor.process(new Int16Array(1000), 1000);

        // Release lands at chip-time 1323, ie. 323 samples into this second call.
        expect(sid.clockLog).toEqual([1000, 323, 677]);
        expect(processor.getInterpreter().hasPendingAdsrRelease(0)).toBe(false);
    });

    test('note off before the hold resolves clears the pending release, and the chip clocks straight through the originally-scheduled release sample without incident', () => {
        const { file, track } = createFile();

        track.events.push(controllerEvent(0, 0, AdsrWorkaroundGlobal, 127));
        track.events.push(controllerEvent(0, 0, AdsrWorkaroundChannel, 127));

        const noteOn = new NoteOnEvent(0, 0);
        noteOn.key = 60;
        track.events.push(noteOn);

        // Note off well before holdSamples (1323) have elapsed.
        const noteOff = new NoteOffEvent(500, 0);
        noteOff.key = 60;
        track.events.push(noteOff);

        track.events.push(new EndOfTrackEvent(5000));

        const { processor, sid } = createProcessor(file);
        processor.process(new Int16Array(5500), 5500);

        // The clock still splits at the originally-scheduled release sample (500 + holdSamples =
        // 1823) - Processor doesn't bother cancelling a stale schedule on note off, since firing it
        // late is a guaranteed no-op once MidiInterpreter's own pending flag is already clear (see
        // adsrWorkaroundInterpreter.test.ts's "releaseAdsrHold is a no-op..." case). What matters is
        // no further register writes happen at that split - just the harmless extra clock() call.
        expect(sid.clockLog).toEqual([500, holdSamples - 500, 5500 - (500 + (holdSamples - 500))]);
        expect(processor.getInterpreter().hasPendingAdsrRelease(0)).toBe(false);

        // Exactly the writes note on (zero + gate-raise, prime) and note off (gate-clear, restore)
        // make - the harmless late releaseAdsrHold() call adds none of its own, proving it's a true
        // no-op rather than something that happens to write back the same values.
        expect(sid.writeLog.filter(w => w.offset === 4).length).toBe(3);
        expect(sid.writeLog.filter(w => w.offset === 5).length).toBe(2);
        expect(sid.writeLog.filter(w => w.offset === 6).length).toBe(2);
    });

    test('holds armed on two different channels each resolve at their own exact sample', () => {
        const { file, track } = createFile();

        track.events.push(controllerEvent(0, 0, AdsrWorkaroundGlobal, 127));
        track.events.push(controllerEvent(0, 0, AdsrWorkaroundChannel, 127));
        track.events.push(controllerEvent(0, 1, AdsrWorkaroundChannel, 127));

        const noteOnChannel0 = new NoteOnEvent(0, 0);
        noteOnChannel0.key = 60;
        track.events.push(noteOnChannel0);

        // Channel 1's note on arrives 200 samples later, so its hold resolves 200 samples after channel 0's.
        const noteOnChannel1 = new NoteOnEvent(200, 1);
        noteOnChannel1.key = 60;
        track.events.push(noteOnChannel1);

        track.events.push(new EndOfTrackEvent(5000));

        const { processor, sid } = createProcessor(file);
        processor.process(new Int16Array(5200), 5200);

        // Segments: up to channel 0's note on (0, folded into the next), up to channel 1's note on
        // (200), up to channel 0's release (holdSamples - 200), up to channel 1's release (200),
        // then the remainder.
        expect(sid.clockLog).toEqual([200, holdSamples - 200, 200, 5200 - (holdSamples + 200)]);
    });

});

// Covers the other half of the workaround: the "hard restart" Processor schedules ahead of every note on
// (see MidiInterpreter.beginHardRestart). Processor has the whole file, so it looks ahead for the next
// note on of each voice with the workaround on and, restartSamples before it, takes the gate off and
// puts the envelope on its fastest rates - whatever the previous note was doing, and whether or not its
// note off has arrived. See adsrWorkaroundRetrigger.test.ts for why, and for what that does on a real chip.
//
// restartSamples = round(0.040 * 44100) = 1764.
describe('ADSR workaround hard restart scheduling', () => {

    const restartSamples = 1764;

    function note(delta: number, channel: number = 0): NoteOnEvent {
        const event = new NoteOnEvent(delta, channel);
        event.key = 60;
        return event;
    }

    function off(delta: number, channel: number = 0): NoteOffEvent {
        const event = new NoteOffEvent(delta, channel);
        event.key = 60;
        return event;
    }

    function enableWorkaround(track: Track, channel: number = 0): void {
        track.events.push(controllerEvent(0, 0, AdsrWorkaroundGlobal, 127));
        track.events.push(controllerEvent(0, channel, AdsrWorkaroundChannel, 127));
    }

    // NB: Writes to one voice's control, attack/decay and sustain/release registers, as [sample, register
    // (4, 5 or 6), value], from sample `from` up to but not including sample `to`
    function envelopeWrites(sid: FakeSid, from: number, to: number, channel: number = 0): number[][] {
        return sid.timedWriteLog
            .filter(w => w.sample >= from && w.sample < to && w.offset >= channel * 7 + 4 && w.offset <= channel * 7 + 6)
            .map(w => [w.sample, w.offset - channel * 7, w.value]);
    }

    // NB: The whole of what a hard restart at `sample` writes: gate off (0x20 being the saw waveform
    // SidChipAdapter starts every voice on), then attack/decay and sustain/release of zero
    const hardRestartAt = (sample: number) => [[sample, 4, 0x20], [sample, 5, 0x00], [sample, 6, 0x00]];

    test('a note on is preceded, restartSamples earlier, by a hard restart', () => {
        const { file, track } = createFile();

        pushMaxAdsrValues(track, 0);
        enableWorkaround(track);
        track.events.push(note(0), off(3000), note(2000), new EndOfTrackEvent(5000));

        const { processor, sid } = createProcessor(file);
        processor.process(new Int16Array(10000), 10000);

        const restartAt = 5000 - restartSamples;

        expect(envelopeWrites(sid, 3001, 5000)).toEqual(hardRestartAt(restartAt));

        // The note on itself is as it ever was: a clean gate edge, primed, and restored holdSamples later
        expect(envelopeWrites(sid, 5000, 10000)).toEqual([
            [5000, 4, 0x00], [5000, 5, 0x00], [5000, 6, 0xF0], [5000, 4, 0x21],
            [5000 + holdSamples, 5, 0xFF], [5000 + holdSamples, 6, 0xFF],
        ]);

        expect(sid.clockLog).toEqual([holdSamples, 3000 - holdSamples, restartAt - 3000, restartSamples, holdSamples, 5000 - holdSamples]);
    });

    test('a note still sounding is cut off by the hard restart, and its own note off then writes nothing', () => {
        const { file, track } = createFile();

        pushMaxAdsrValues(track, 0);
        enableWorkaround(track);

        // The first note ends on the very sample the second begins
        track.events.push(note(0), off(5000), note(0), new EndOfTrackEvent(5000));

        const { processor, sid } = createProcessor(file);
        processor.process(new Int16Array(10000), 10000);

        const restartAt = 5000 - restartSamples;

        expect(envelopeWrites(sid, holdSamples + 1, 5000)).toEqual(hardRestartAt(restartAt));

        // At 5000: nothing from the note off (the gate is already off, and the real release rate mustn't
        // replace the restart's), then the note on
        expect(envelopeWrites(sid, 5000, 5001)).toEqual([[5000, 4, 0x00], [5000, 5, 0x00], [5000, 6, 0xF0], [5000, 4, 0x21]]);
    });

    test('a note off arriving during the hard restart writes nothing', () => {
        const { file, track } = createFile();

        pushMaxAdsrValues(track, 0);
        enableWorkaround(track);
        track.events.push(note(0), off(4500), note(500), new EndOfTrackEvent(5000));

        const { processor, sid } = createProcessor(file);
        processor.process(new Int16Array(10000), 10000);

        expect(envelopeWrites(sid, holdSamples + 1, 5000)).toEqual(hardRestartAt(5000 - restartSamples));
    });

    test("an envelope change arriving during the hard restart is held back until the note on's hold is released", () => {
        const { file, track } = createFile();

        pushMaxAdsrValues(track, 0);
        enableWorkaround(track);
        track.events.push(note(0), off(3000), controllerEvent(1000, 0, Decay, 0), controllerEvent(0, 0, Release, 0), note(1000), new EndOfTrackEvent(5000));

        const { processor, sid } = createProcessor(file);
        processor.process(new Int16Array(10000), 10000);

        expect(envelopeWrites(sid, 3001, 5000)).toEqual(hardRestartAt(5000 - restartSamples));
        expect(envelopeWrites(sid, 5001, 10000)).toEqual([[5000 + holdSamples, 5, 0xF0], [5000 + holdSamples, 6, 0xF0]]);
    });

    test('a note on less than restartSamples after the last gets no hard restart, which would only cut that one off as it started', () => {
        const { file, track } = createFile();

        pushMaxAdsrValues(track, 0);
        enableWorkaround(track);
        track.events.push(note(0), note(restartSamples - 1), new EndOfTrackEvent(5000));

        const { processor, sid } = createProcessor(file);
        processor.process(new Int16Array(8000), 8000);

        expect(envelopeWrites(sid, holdSamples + 1, restartSamples - 1)).toEqual([]);
        expect(sid.clockLog).toEqual([holdSamples, restartSamples - 1 - holdSamples, holdSamples, 5000 - holdSamples]);
    });

    test('a note on within restartSamples of the start gets as much of a hard restart as there is room for', () => {
        const { file, track } = createFile();

        pushMaxAdsrValues(track, 0);
        enableWorkaround(track);
        track.events.push(note(500), new EndOfTrackEvent(5000));

        const { processor, sid } = createProcessor(file);
        processor.process(new Int16Array(5500), 5500);

        // NB: After the envelope values the file itself sets at 0, whatever order the two were found in
        expect(envelopeWrites(sid, 0, 500).slice(-3)).toEqual(hardRestartAt(0));
        expect(sid.clockLog).toEqual([500, holdSamples, 5000 - holdSamples]);
    });

    test('a voice without the workaround gets no hard restart', () => {
        const { file, track } = createFile();

        pushMaxAdsrValues(track, 0);
        pushMaxAdsrValues(track, 1);
        enableWorkaround(track, 1);
        track.events.push(note(0, 0), off(3000, 0), note(2000, 0), new EndOfTrackEvent(5000));

        const { processor, sid } = createProcessor(file);
        processor.process(new Int16Array(10000), 10000);

        expect(envelopeWrites(sid, 3001, 5000)).toEqual([]);
        expect(sid.clockLog).toEqual([3000, 2000, 5000]);
    });

    test('a note whose voice has the workaround turned off before it plays gets no hard restart', () => {
        const { file, track } = createFile();

        pushMaxAdsrValues(track, 0);
        enableWorkaround(track);
        track.events.push(note(0), off(3000), controllerEvent(1000, 0, AdsrWorkaroundChannel, 0), note(1000), new EndOfTrackEvent(5000));

        const { processor, sid } = createProcessor(file);
        processor.process(new Int16Array(10000), 10000);

        expect(envelopeWrites(sid, 3001, 5000)).toEqual([]);
    });

    test('each voice is restarted ahead of its own notes', () => {
        const { file, track } = createFile();

        enableWorkaround(track, 0);
        enableWorkaround(track, 1);
        track.events.push(note(0, 0), note(200, 1), note(4800, 0), note(200, 1), new EndOfTrackEvent(5000));

        const { processor, sid } = createProcessor(file);
        processor.process(new Int16Array(10200), 10200);

        expect(envelopeWrites(sid, 200 + holdSamples + 1, 5000, 0)).toEqual(hardRestartAt(5000 - restartSamples));
        expect(envelopeWrites(sid, 200 + holdSamples + 1, 5200, 1)).toEqual(hardRestartAt(5200 - restartSamples));
    });

    test("a hard restart lands on its sample whatever size of buffer it's rendered in", () => {
        const { file, track } = createFile();

        pushMaxAdsrValues(track, 0);
        enableWorkaround(track);
        track.events.push(note(0), off(3000), note(2000), new EndOfTrackEvent(5000));

        const { processor, sid } = createProcessor(file);

        for (let call = 0; call < 10; call++)
            processor.process(new Int16Array(1000), 1000);

        expect(envelopeWrites(sid, 3001, 5000)).toEqual(hardRestartAt(5000 - restartSamples));
    });

    test('a hard restart is timed in samples, not ticks, across a change of tempo', () => {
        const { file, track } = createFile();

        pushMaxAdsrValues(track, 0);
        enableWorkaround(track);

        // Half speed from sample 1000: the 2000 ticks from there to the second note on take 4000 samples
        const tempo = new SetTempoEvent(500);
        tempo.bpm = bpm / 2;

        track.events.push(note(0), off(500), tempo, note(2000), new EndOfTrackEvent(5000));

        const { processor, sid } = createProcessor(file);
        processor.process(new Int16Array(8000), 8000);

        expect(envelopeWrites(sid, 501, 5000)).toEqual(hardRestartAt(5000 - restartSamples));
        expect(envelopeWrites(sid, 5000, 5001).slice(-1)).toEqual([[5000, 4, 0x21]]);
    });

    test('when looping, the first note of the next pass is restarted before the end of this one', () => {
        const { file, track } = createFile();

        pushMaxAdsrValues(track, 0);
        enableWorkaround(track);
        track.events.push(note(0), off(3000), new EndOfTrackEvent(2000));

        const { processor, sid } = createProcessor(file);
        processor.process(new Int16Array(12000), 12000, true);

        expect(envelopeWrites(sid, 3001, 5000)).toEqual(hardRestartAt(5000 - restartSamples));
        expect(envelopeWrites(sid, 8001, 10000)).toEqual(hardRestartAt(10000 - restartSamples));
    });

    test('when looping from a point, the first note after it is restarted before the end of each pass', () => {
        const { file, track } = createFile();

        pushMaxAdsrValues(track, 0);
        enableWorkaround(track);

        // 5000 ticks, with the second note on at 2000 - from where each later pass, of 3000, begins
        track.events.push(note(0), off(1000), note(1000), off(1000), new EndOfTrackEvent(2000));

        const { processor, sid } = createProcessor(file);
        processor.process(new Int16Array(12000), 12000, { from: 2000 });

        expect(envelopeWrites(sid, 3001, 5000)).toEqual(hardRestartAt(5000 - restartSamples));
        expect(envelopeWrites(sid, 6001, 8000)).toEqual(hardRestartAt(8000 - restartSamples));
        expect(envelopeWrites(sid, 9001, 11000)).toEqual(hardRestartAt(11000 - restartSamples));
    });

    test('when not looping, nothing is restarted at the end of the file', () => {
        const { file, track } = createFile();

        pushMaxAdsrValues(track, 0);
        enableWorkaround(track);
        track.events.push(note(0), off(3000), new EndOfTrackEvent(2000));

        const { processor, sid } = createProcessor(file);
        processor.process(new Int16Array(5000), 5000);

        expect(envelopeWrites(sid, 3001, 5000)).toEqual([]);
    });

});

