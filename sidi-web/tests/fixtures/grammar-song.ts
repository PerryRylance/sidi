// NB: Rendered by tests/node/render.test.ts. Deliberately TypeScript-only syntax and an extensionless import,
// neither of which plain Node can load - so it only renders if `sidi render` switched tsx on.

import { File, NoteOffEvent, NoteOnEvent, Track } from "@perry-rylance/midi";
import { PulseEvent, PulseWidthEvent, SustainEvent } from "../../src/Grammar";

enum Key
{
    MiddleC = 60,
}

const ticks: number = 480;

export default new File().tracks([
    new Track().events([
        new PulseEvent(0, 0, true),
        new PulseWidthEvent(0, 0, 0x40),
        new SustainEvent(0, 0, 0x7f),
        new NoteOnEvent(0, 0, Key.MiddleC, 127),
        new NoteOffEvent(ticks, 0, Key.MiddleC, 0),
    ]),
]);
