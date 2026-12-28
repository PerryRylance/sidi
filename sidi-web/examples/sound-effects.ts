import { File, NoteOffEvent, NoteOnEvent, PitchBendRangeEventsFactory, PitchWheelEvent, Track } from "@perry-rylance/midi";
import { AdsrWorkaroundChannelEvent, AdsrWorkaroundGlobalEvent } from "../src/Grammar";
import { ramp } from "@perry-rylance/midi-macros";

const ppqn = 480;

const file = new File()
    .tracks([
        new Track().events([
            new AdsrWorkaroundGlobalEvent(0, true),
            ...( [0, 1, 2].map(channel => new AdsrWorkaroundChannelEvent(0, channel, true)) )
        ]),
        new Track().events([
            ...PitchBendRangeEventsFactory.create(0, 56),
            new NoteOnEvent(60),
            ...ramp(ppqn * 4, ppqn, 0, 1, (delta, value, index) => 
                new PitchWheelEvent()
                    .delta(delta)
                    .amount(Math.sin(value * 360) * (index / ppqn))
            ),
            new NoteOffEvent(60)
        ])        
    ]);

file.resolution.ticksPerQuarterNote = ppqn;

export default file;
