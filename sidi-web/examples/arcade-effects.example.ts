import {
    DecayEvent, FilterBandPassEvent, FilterCutoffEvent, FilterLowPassEvent, FilterResonanceEvent,
    Oscillator3MuteEvent, PulseWidthEvent, RingEvent, SustainEvent, SyncEvent, TestEvent
} from "../src/Grammar";
import { Effect, bend, bendAll, clean, lerp, mulberry32, nib, off, on, sine, voice, wave, renderEffects } from "./fx-kit";

const effects: Effect[] = [

    // NB: The classic: a pulse wave diving through the whole keyboard with its width sweeping, doubled
    // with a slightly detuned second voice for the chorus-y fatness. Fired twice, the second higher.
    {
        name: "pew pew",
        play: scene => {
            scene.at(0,
                ...clean(),
                ...voice(0, { waves: ["pulse"], d: 6, s: 0, r: 2 }),
                ...voice(1, { waves: ["pulse"], d: 6, s: 0, r: 2, pw: 0x30 })
            );

            [0, 150].forEach((start, shot) => {
                const top = shot ? 112 : 100;

                scene.run(start, start + 120, 2, (p) => [
                    ...bendAll(lerp(top, 34, p ** 0.55), [0, 0.4]),
                    new PulseWidthEvent(0, 0, Math.round(lerp(0x18, 0x58, p)))
                ]);
                scene.at(start, ...on(0, 1));
                scene.at(start + 130, ...off(0, 1));
            });

            return 460;
        }
    },

    // NB: An arpeggio at about 26 steps a second, the way a one voice chip fakes a chord, then the top
    // note held with vibrato and a pulse width shimmer
    {
        name: "level up",
        play: scene => {
            scene.at(0,
                ...clean(),
                ...voice(0, { waves: ["pulse"], d: 9, s: 11, r: 4 }),
                ...voice(1, { waves: ["pulse"], d: 9, s: 11, r: 4, pw: 0x20 })
            );

            const steps = [0, 4, 7, 12, 16, 19, 24, 28];

            steps.forEach((interval, i) => scene.at(i * 38, ...bendAll(60 + interval, [0, -0.15])));
            scene.at(0, ...on(0, 1));

            const hold = steps.length * 38;

            scene.run(hold, hold + 340, 3, (p, ms) => [
                ...bendAll(88 + sine((ms - hold) / 1000 * 6) * 0.35 * Math.min(1, p * 4), [0, -0.15]),
                new PulseWidthEvent(0, 0, Math.round(lerp(0x40, 0x14, p)))
            ]);

            scene.at(hold + 360, ...off(0, 1));
            return hold + 360 + 300;
        }
    },

    // NB: Hard sync. The third oscillator is muted but still resets the first one's phase every cycle,
    // so sweeping the first against a wobbling third gives that screaming, formant-swept timbre.
    {
        name: "sync scream",
        play: scene => {
            scene.at(0,
                ...clean(),
                new Oscillator3MuteEvent(0, true),
                ...voice(0, { waves: ["saw"], d: 0, s: 13, r: 3 }),
                ...voice(2, { waves: ["triangle"] }),
                new SyncEvent(0, 0, true)
            );

            scene.at(0, bend(0, 48), bend(2, 48), ...on(0, 2));

            scene.run(0, 650, 2, (p, ms) => [
                bend(0, p < 0.6 ? lerp(48, 100, p / 0.6) : lerp(100, 55, (p - 0.6) / 0.4)),
                bend(2, 48 + sine(ms / 1000 * 7) * 1.5)
            ]);

            scene.at(680, ...off(0, 2));
            return 680 + 120;
        }
    },

    // NB: Ring modulation against an unrelated frequency is the classic way to get something metallic
    // and wrong. Three strikes, each retriggering the envelope, each a bit higher and less in tune.
    {
        name: "clang",
        play: scene => {
            scene.at(0,
                ...clean(),
                new Oscillator3MuteEvent(0, true),
                ...voice(0, { waves: ["triangle"], d: 9, s: 0, r: 5 }),
                ...voice(2, { waves: ["triangle"] }),
                new RingEvent(0, 0, true)
            );

            [[0, 55, 61.3], [150, 59, 66.1], [300, 64, 70.7]].forEach(([ms, key, mod]) => {
                scene.at(ms, bend(0, key), bend(2, mod), ...on(0, 2));
                scene.at(ms + 140, ...off(0, 2));
            });

            return 300 + 140 + 500;
        }
    },

    // NB: Pulse width wobbling at audio-ish rates fakes a thick, phasing sound, then retriggered pitch
    // flicks turn it into bubbling goo
    {
        name: "gloop",
        play: scene => {
            scene.at(0, ...clean(), ...voice(0, { waves: ["pulse"], d: 5, s: 0, r: 1 }));

            [[0, 38, 66], [140, 42, 74], [280, 46, 88]].forEach(([start, from, to]) => {
                scene.at(start, bend(0, from), ...on(0));

                scene.run(start, start + 100, 2, (p, ms) => [
                    bend(0, lerp(from, to, p ** 0.7)),
                    new PulseWidthEvent(0, 0, Math.round(lerp(0x10, 0x70, 0.5 + sine((ms - start) / 1000 * 22) * 0.5)))
                ]);

                scene.at(start + 110, ...off(0));
            });

            return 280 + 110 + 120;
        }
    },

    // NB: Two oscillators and white noise through a resonant band pass, the cutoff swept up and back
    // down. Wide open resonance turns the noise nearly tonal, which is the "warp" part.
    {
        name: "warp",
        play: scene => {
            scene.at(0,
                ...clean(),
                new FilterBandPassEvent(0, true),
                new FilterResonanceEvent(0, nib(13)),
                ...voice(0, { waves: ["noise"], d: 0, s: 14, r: 3, filter: true }),
                ...voice(1, { waves: ["saw"], d: 0, s: 8, r: 3, filter: true })
            );

            scene.at(0, bend(0, 100), bend(1, 30), ...on(0, 1));

            scene.run(0, 800, 3, (p) => [
                new FilterCutoffEvent(0, Math.round(p < 0.6 ? lerp(4, 124, (p / 0.6) ** 2) : lerp(124, 6, ((p - 0.6) / 0.4) ** 0.6))),
                bend(1, lerp(30, 84, p ** 1.5))
            ]);

            scene.at(830, ...off(0, 1));
            return 830 + 150;
        }
    },

    // NB: A random walk through a pentatonic scale at 55 steps a second, with a noise tick on every
    // third step, and a ping at the end. Sounds like a machine thinking, or a modem that's had a stroke.
    {
        name: "data burst",
        play: scene => {
            const random = mulberry32(1982);
            const pentatonic = [0, 2, 4, 7, 9];

            scene.at(0, ...clean(), ...voice(0, { waves: ["pulse"], s: 12, r: 0, pw: 0x20 }));
            scene.at(0, bend(0, 72), ...on(0));

            const steps = 30;
            const step = 18;

            for (let i = 0; i < steps; i++)
            {
                const key = 48 + 12 * Math.floor(random() * 3) + pentatonic[Math.floor(random() * pentatonic.length)];

                scene.at(i * step, ...wave(0, "pulse"), bend(0, key), new PulseWidthEvent(0, 0, 0x10 + Math.floor(random() * 0x50)));

                if (i % 3 === 2)
                    scene.at(i * step + 11, ...wave(0, "noise"), bend(0, 100));
            }

            const end = steps * step;

            scene.at(end, ...wave(0, "pulse"), new DecayEvent(0, 0, nib(8)), new SustainEvent(0, 0, 0), bend(0, 96), ...on(0));
            scene.at(end + 40, ...off(0));

            return end + 40 + 300;
        }
    },

    // NB: Pulses the oscillator's TEST bit, which holds it at zero. Chopping a sawtooth with it at an
    // accelerating rate gives a charge-up whine that's really a stutter, and the final noise crack
    // is the release.
    {
        name: "charge",
        play: scene => {
            scene.at(0, ...clean(), ...voice(0, { waves: ["saw"], d: 0, s: 14, r: 0 }));
            scene.at(0, bend(0, 36), ...on(0));

            const length = 900;

            scene.run(0, length, 1, (p) => bend(0, lerp(36, 84, p ** 1.4)));

            for (let ms = 0; ms < length;)
            {
                const period = lerp(95, 5, (ms / length) ** 0.8);

                scene.at(ms, new TestEvent(0, 0, true));
                scene.at(ms + period * 0.45, new TestEvent(0, 0, false));
                ms += period;
            }

            scene.at(length, new TestEvent(0, 0, false), ...wave(0, "noise"), new DecayEvent(0, 0, nib(6)), new SustainEvent(0, 0, 0), ...on(0));
            scene.run(length, length + 180, 3, (p) => bend(0, lerp(104, 40, p)));
            scene.at(length + 200, ...off(0));

            return length + 200 + 100;
        }
    },

    // NB: A saw and a pulse an octave down through a resonant low pass whose cutoff wobbles at a rate
    // that speeds up, then the pitch falls off a cliff
    {
        name: "wub",
        play: scene => {
            scene.at(0,
                ...clean(),
                new FilterLowPassEvent(0, true),
                new FilterResonanceEvent(0, nib(11)),
                ...voice(0, { waves: ["saw"], s: 15, r: 3, filter: true }),
                ...voice(1, { waves: ["pulse"], s: 12, r: 3, pw: 0x30, filter: true })
            );

            scene.at(0, ...bendAll(36, [0, -12]), ...on(0, 1));

            let phase = 0;
            const length = 950;

            scene.run(0, length, 2, (p) => {
                phase += lerp(3, 17, p) * 0.002;

                return [
                    new FilterCutoffEvent(0, Math.round(64 + 56 * sine(phase))),
                    ...bendAll(p < 0.85 ? 36 : lerp(36, 6, ((p - 0.85) / 0.15) ** 1.5), [0, -12])
                ];
            });

            scene.at(length + 20, ...off(0, 1));
            return length + 20 + 120;
        }
    },

    // NB: A sad trombone. Comedy is a valid use of 3 voices. The low pass cutoff pops open on every
    // note for the "wah", and the last one slides and develops a nervous vibrato.
    {
        name: "womp womp",
        play: scene => {
            scene.at(0,
                ...clean(),
                new FilterLowPassEvent(0, true),
                new FilterResonanceEvent(0, nib(5)),
                ...voice(0, { waves: ["pulse"], a: 2, s: 13, r: 2, pw: 0x24, filter: true }),
                ...voice(1, { waves: ["saw"], a: 2, s: 11, r: 2, filter: true })
            );

            const notes = [[0, 62], [390, 61], [780, 60], [1170, 59]];

            notes.forEach(([start, key], i) => {
                const last = i === notes.length - 1;
                const length = last ? 900 : 340;

                scene.at(start, ...bendAll(key, [0, -0.12]), ...on(0, 1));

                scene.run(start, start + length, 5, (p, ms) => {
                    const slide = last ? Math.max(0, (ms - start - 250) / 650) : 0;
                    const vibrato = last ? sine((ms - start) / 1000 * 5.5) * 0.9 * slide : 0;

                    return [
                        new FilterCutoffEvent(0, Math.round(p < 0.3 ? lerp(18, 85, p / 0.3) : lerp(85, 45, (p - 0.3) / 0.7))),
                        ...bendAll(key - slide * 7 + vibrato, [0, -0.12])
                    ];
                });

                scene.at(start + length, ...off(0, 1));
            });

            return 1170 + 900 + 150;
        }
    },

    // NB: The one voice chord trick: three notes of a triad time-sliced 2ms each, which the ear fuses
    // into a buzzy chord. The root glides up as a major chord, then down as a minor one.
    {
        name: "ghost chord",
        play: scene => {
            scene.at(0, ...clean(), ...voice(0, { waves: ["pulse"], d: 0, s: 13, r: 3, pw: 0x20 }));

            const up = [0, 4, 7];
            const down = [0, 3, 7];
            const length = 800;

            scene.at(0, bend(0, 48), ...on(0));

            let step = 0;

            scene.run(0, length, 2, (p) => {
                const chord = p < 0.5 ? up : down;
                const root = p < 0.5 ? lerp(48, 72, p / 0.5) : lerp(72, 40, (p - 0.5) / 0.5);

                return [
                    bend(0, root + chord[step++ % chord.length]),
                    new PulseWidthEvent(0, 0, Math.round(lerp(0x14, 0x60, 0.5 + sine(p * 3) * 0.5)))
                ];
            });

            scene.at(length, ...off(0));
            return length + 150;
        }
    }

];

export default renderEffects(effects);
