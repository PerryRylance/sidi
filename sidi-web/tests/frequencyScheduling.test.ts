import { describe, expect, test } from "vitest";
import { File, Track, SetTempoEvent, EndOfTrackEvent, NoteOnEvent, ControllerEvent, Event } from "@perry-rylance/midi";
import Processor from "../src/Processor";
import SidChipAdapter from "../src/SidChipAdapter";
import ContinuousController from "../src/ContinuousController";
import { FrequencyEventsFactory } from "../src/Grammar";
import FakeSid from "./support/FakeSid";

const { Attack, Decay, Sustain, Release, AdsrWorkaroundGlobal, AdsrWorkaroundChannel } = ContinuousController;

// Covers when, in the output, a direct frequency (see frequency.test.ts) reaches the chip, and that
// it leaves the ADSR workaround's scheduling alone. Set up as adsrWorkaroundScheduling.test.ts is,
// so that 1 MIDI tick is exactly 1 sample.
const sampleRate = 44100;
const ticksPerQuarterNote = 441;
const bpm = 6000;
const holdSamples = 1323;
const restartSamples = 1764;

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

function noteOn(delta: number, channel: number, key: number): NoteOnEvent {
    const event = new NoteOnEvent(delta, channel);
    event.key = key;
    return event;
}

// NB: The factory's events all have a delta of zero, this puts the first of them delta ticks on
function frequencyEvents(delta: number, channel: number, registerValue: number): Event[] {
    const events = [...FrequencyEventsFactory.create(channel, registerValue)];
    events[0].delta = delta;
    return events;
}

function createProcessor(file: File): { processor: Processor, sid: FakeSid } {
    const sid = new FakeSid();
    const adapter = new SidChipAdapter(sid as any);
    sid.writeLog.length = 0;
    sid.timedWriteLog.length = 0;

    const processor = new Processor(adapter, file, sampleRate);
    return { processor, sid };
}

function frequencyWrites(sid: FakeSid, channel: number = 0) {
    const address = channel * 7;
    return sid.timedWriteLog.filter(w => w.offset === address || w.offset === address + 1);
}

// NB: The frequency in force over each stretch of output - the last low and high byte written
// before each sample at which either changed
function frequencyHeard(sid: FakeSid, channel: number = 0): Array<{ sample: number, value: number }> {
    const address = channel * 7;
    const heard: Array<{ sample: number, value: number }> = [];
    let lo = 0;
    let hi = 0;

    for (const write of frequencyWrites(sid, channel))
    {
        if (write.offset === address) lo = write.value;
        else hi = write.value;

        if (heard.length && heard[heard.length - 1].sample === write.sample)
            heard[heard.length - 1].value = lo | (hi << 8);
        else
            heard.push({ sample: write.sample, value: lo | (hi << 8) });
    }

    return heard;
}

describe('direct frequency scheduling', () => {

    test('a frequency lands as one pair of writes on the sample of its tick', () => {
        const { file, track } = createFile();

        track.events.push(...frequencyEvents(100, 0, 0xABCD));
        track.events.push(new EndOfTrackEvent(400));

        const { processor, sid } = createProcessor(file);
        processor.process(new Int16Array(500), 500);

        expect(frequencyWrites(sid)).toEqual([
            { sample: 100, offset: 0, value: 0xCD },
            { sample: 100, offset: 1, value: 0xAB },
        ]);
    });

    test.each([
        ['after', false],
        ['before', true],
    ])("a frequency %s a note on in the same tick is the only frequency heard, the note's own never is", (_name, frequencyFirst) => {
        const { file, track } = createFile();

        if (frequencyFirst)
        {
            track.events.push(...frequencyEvents(100, 0, 0xABCD));
            track.events.push(noteOn(0, 0, 60));
        }
        else
        {
            track.events.push(noteOn(100, 0, 60));
            track.events.push(...frequencyEvents(0, 0, 0xABCD));
        }

        track.events.push(new EndOfTrackEvent(400));

        const { processor, sid } = createProcessor(file);
        processor.process(new Int16Array(500), 500);

        expect(frequencyHeard(sid)).toEqual([{ sample: 100, value: 0xABCD }]);
    });

    test('a frequency holds until a later note on', () => {
        const { file, track } = createFile();

        track.events.push(noteOn(100, 0, 60));
        track.events.push(...frequencyEvents(0, 0, 0xABCD));
        track.events.push(noteOn(200, 0, 60));
        track.events.push(new EndOfTrackEvent(200));

        const { processor, sid } = createProcessor(file);
        processor.process(new Int16Array(500), 500);

        expect(frequencyHeard(sid)).toEqual([
            { sample: 100, value: 0xABCD },
            { sample: 300, value: 0x1167 },
        ]);
    });

    test('a sweep of frequencies lands each on its own sample', () => {
        const { file, track } = createFile();

        track.events.push(noteOn(100, 0, 60));
        track.events.push(...frequencyEvents(0, 0, 0x1000));
        track.events.push(...frequencyEvents(10, 0, 0x0FF0));
        track.events.push(...frequencyEvents(10, 0, 0x0FE0));
        track.events.push(new EndOfTrackEvent(380));

        const { processor, sid } = createProcessor(file);
        processor.process(new Int16Array(500), 500);

        expect(frequencyHeard(sid)).toEqual([
            { sample: 100, value: 0x1000 },
            { sample: 110, value: 0x0FF0 },
            { sample: 120, value: 0x0FE0 },
        ]);
    });

    test('a frequency lands on its sample whatever size of buffer it is rendered in', () => {
        for (const size of [1, 7, 64, 500])
        {
            const { file, track } = createFile();

            track.events.push(noteOn(100, 0, 60));
            track.events.push(...frequencyEvents(0, 0, 0xABCD));
            track.events.push(new EndOfTrackEvent(400));

            const { processor, sid } = createProcessor(file);

            for (let rendered = 0; rendered < 500; rendered += size)
                processor.process(new Int16Array(size), Math.min(size, 500 - rendered));

            expect(frequencyHeard(sid)).toEqual([{ sample: 100, value: 0xABCD }]);
        }
    });

    test('the ADSR workaround still restarts, primes and releases a note that has a frequency with it', () => {
        const { file, track } = createFile();

        for (const controller of [Attack, Decay, Sustain, Release])
            track.events.push(controllerEvent(0, 0, controller, 127));

        track.events.push(controllerEvent(0, 0, AdsrWorkaroundGlobal, 127));
        track.events.push(controllerEvent(0, 0, AdsrWorkaroundChannel, 127));

        track.events.push(noteOn(3000, 0, 60));
        track.events.push(...frequencyEvents(0, 0, 0xABCD));
        track.events.push(new EndOfTrackEvent(3000));

        const { processor, sid } = createProcessor(file);
        processor.process(new Int16Array(6000), 6000);

        expect(frequencyHeard(sid)).toEqual([{ sample: 3000, value: 0xABCD }]);

        // NB: Everything written to the envelope and control registers after the patch's own values
        // were set up at the start: the hard restart, the note on's priming, and the hold's release
        const envelopeWrites = sid.timedWriteLog.filter(w => w.sample > 0 && w.offset >= 4 && w.offset <= 6);

        expect(envelopeWrites).toEqual([
            { sample: 3000 - restartSamples, offset: 4, value: 0x20 },
            { sample: 3000 - restartSamples, offset: 5, value: 0x00 },
            { sample: 3000 - restartSamples, offset: 6, value: 0x00 },
            { sample: 3000, offset: 4, value: 0x00 },
            { sample: 3000, offset: 5, value: 0x00 },
            { sample: 3000, offset: 6, value: 0xF0 },
            { sample: 3000, offset: 4, value: 0x21 },
            { sample: 3000 + holdSamples, offset: 5, value: 0xFF },
            { sample: 3000 + holdSamples, offset: 6, value: 0xFF },
        ]);
    });

    test('frequency events alone, with no note on, get no hard restart', () => {
        const { file, track } = createFile();

        track.events.push(controllerEvent(0, 0, AdsrWorkaroundGlobal, 127));
        track.events.push(controllerEvent(0, 0, AdsrWorkaroundChannel, 127));
        track.events.push(...frequencyEvents(3000, 0, 0xABCD));
        track.events.push(new EndOfTrackEvent(3000));

        const { processor, sid } = createProcessor(file);
        processor.process(new Int16Array(6000), 6000);

        expect(sid.timedWriteLog.filter(w => w.offset >= 4 && w.offset <= 6)).toEqual([]);
        expect(frequencyHeard(sid)).toEqual([{ sample: 3000, value: 0xABCD }]);
    });

});
