import { AftertouchEvent, ChannelAftertouchEvent, Event, File, NoteOffEvent, NoteOnEvent, PitchBendRangeEventsFactory, PitchWheelEvent, SetTempoEvent, Track } from "@perry-rylance/midi";
import { AdsrWorkaroundChannelEvent, AdsrWorkaroundGlobalEvent, DecayEvent, FilterBandPassEvent, FilterCutoffEvent, FilterEnableEvent, FilterLowPassEvent, FilterResonanceEvent, NoiseEvent, PulseEvent, PulseWidthEvent, SawEvent, SustainEvent, TriangleEvent } from "../src/Grammar";
import { ramp, repeat, channel, parallel, interpolate, cycle, fit } from "@perry-rylance/midi-macros";
import { snare, patches } from "./snare.example";

const bpm = 185;
const ppqn = 480;
const root = 29;

const percussion = {
    kick: () => {

        const pitch = 29;

        return [
            ...ramp(
                ppqn,
                ppqn / 4,
                0,
                1,
                (delta, x) => new PitchWheelEvent(
                    delta, 
                    2,
                    Math.pow(((1 - x) * (1 - x)), 4)
                )
            ),
        ];

    },
    snare: (delta: number = 0) => {

        const measure = (events: Event[]) => events
            .map(event => Number(event.delta))
            .reduce((prev, curr) => prev + curr);

        const original = snare(patches.tooch);
        const fitted = fit(ppqn, original, (delta) => new AftertouchEvent(delta));

        fitted[0].delta = delta;

        return fitted;
        
    }
}

const bass = {
    init: () => [
        new SawEvent().enabled(false),
        new PulseEvent().enabled(true),
        new PulseWidthEvent().value(0x3F),
        ...PitchBendRangeEventsFactory.create(2, 48),
    ],
    ostinato: () => [0, 1, null, 0, 1, 0, null, 1].flatMap((octave, index, arr) => {

        if(octave === null)
            return [];

        const quaver = ppqn / 2;
        const afterRest = index > 0 && arr[index - 1] === null;
        const pitch = root + octave * 12;

        return [
            new NoteOnEvent(afterRest ? quaver : 0).key(pitch),
            new NoteOffEvent(quaver).key(pitch)
        ];
    }),
    pulseWaveCycle: (bars: number) => cycle(
        ppqn * 4 * bars, 
        8 * 60,
        ppqn * 8,
        (delta, value) => new PulseWidthEvent(delta).value( 
            Math.round(
                0x3F + Math.sin(value) * 0x2F
            )
        )
    )
};

const file = new File()
    .tracks([
        new Track().events([
            new SetTempoEvent().bpm(bpm),
            new AdsrWorkaroundGlobalEvent(0, true),
            ...( [0, 1, 2].map(channel => new AdsrWorkaroundChannelEvent(0, channel, true)) )
        ]),
        // NB: Lead
        // NB: Snare, hats, chords
        new Track().events(
            channel(1, 
                repeat(4, () => percussion.snare(ppqn))
            )
        ),
        // NB: Bass and kick
        new Track().events(
            channel(2, 
                parallel([
                    bass.init(),
                    repeat(2, bass.ostinato),
                    bass.pulseWaveCycle(2),
                    repeat(8, percussion.kick)
                ])
            )
        )
    ]);

file.resolution.ticksPerQuarterNote = ppqn;

export default file;
