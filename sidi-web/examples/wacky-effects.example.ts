import {
    DecayEvent, FilterBandPassEvent, FilterCutoffEvent, FilterHighPassEvent, FilterLowPassEvent, FilterResonanceEvent,
    MainVolumeEvent, Oscillator3MuteEvent, PulseWidthEvent, SustainEvent, SyncEvent, TestEvent
} from "../src/Grammar";
import { Effect, bend, bendAll, clean, lerp, nib, off, on, renderEffects, sine, voice, wave } from "./fx-kit";

// NB: Most trackers update the chip once per frame, 50 or 60 times a second, so a "modulation" is a
// staircase of 20ms steps and anything faster than ~25Hz can't be expressed at all. Here the file is
// written at 2000 ppqn, so a tick is 0.25ms and every effect below can write to the chip 4000 times
// a second. That puts modulation well into audio rate, which is where it stops being vibrato and
// starts being synthesis: FM, PWM formants, a sampled-sounding digi voice, and oscillators
// time-sliced between waveforms or chord tones faster than the ear can separate them.
//
// Whatever they modulate, the writes below are bounded by the CC resolution (7 bits, so the pulse
// width has 128 steps and the cutoff 128) and by what the SID does with the register.
const ppqn = 2000;

// NB: Event rate, in ms, of the audio-rate modulators
const fast = 0.25;

const hz = (key: number) => 440 * 2 ** ((key - 69) / 12);

const effects: Effect[] = [

    // NB: The main volume is a 4 bit DAC that the SID applies to everything, so writing it thousands
    // of times a second plays back a 4 bit sample. This is the "digi" trick from the C64 demo scene (a
    // $D418 sample player), and it's the thing a 50Hz tracker can't touch at all. The voice underneath
    // is just a constant (a pulse with width 0) to give the volume register something to scale.
    // The "sample" is synthesised here, FM with a falling index, with its pitch rising and its
    // amplitude fading. Expect crunch: 4 bits at 4kHz is the sound.
    {
        name: "digi wow",
        play: scene => {
            const length = 900;

            scene.at(0, ...clean(), ...voice(0, { waves: ["pulse"], pw: 0, s: 15 }), ...on(0));

            let phase = 0;

            scene.run(0, length, fast, (p) => {
                phase += lerp(70, 480, p ** 2) * fast / 1000;

                const index = 2.2 * (1 - p);
                const sample = sine(phase + index * sine(phase * 1.5)) * (1 - p) ** 0.6;

                return new MainVolumeEvent(0, nib(Math.round(7.5 + sample * 7.5)));
            });

            scene.at(length, new MainVolumeEvent(0, 0), ...off(0));
            return length;
        }
    },

    // NB: Pulse width moved at 40 - 700Hz instead of the usual 1 - 5Hz. At audio rate PWM is a
    // sideband generator, which is why this growls instead of chorusing. The second voice runs the
    // modulator in antiphase, and the two beat against each other.
    {
        name: "pwm growl",
        play: scene => {
            const length = 1300;

            scene.at(0,
                ...clean(),
                ...voice(0, { waves: ["pulse"], s: 15, r: 3 }),
                ...voice(1, { waves: ["pulse"], s: 15, r: 3 }),
                ...bendAll(36, [0, 0.07]),
                ...on(0, 1)
            );

            let phase = 0;

            scene.run(0, length, fast, (p) => {
                phase += lerp(40, 700, p ** 1.6) * fast / 1000;

                return [
                    new PulseWidthEvent(0, 0, Math.round(64 + 56 * sine(phase))),
                    new PulseWidthEvent(0, 1, Math.round(64 - 56 * sine(phase * 1.01)))
                ];
            });

            scene.run(0, length, 4, p => bendAll(lerp(36, 29, p ** 2), [0, 0.07]));
            scene.at(length, ...off(0, 1));
            return length + 100;
        }
    },

    // NB: Real FM. Three triangle carriers are frequency modulated by writing a sine into the pitch
    // wheel (at ~3.5 times their own frequency, so the sidebands are inharmonic), with the depth
    // (the FM index) falling away as the note decays. 4kHz of pitch writes can carry modulators up
    // to about a kilohertz, so this is for low and mid notes.
    {
        name: "glass fm",
        play: scene => {
            const keys = [48, 55, 63];
            const length = 1500;

            scene.at(0, ...clean(), ...keys.flatMap((_, osc) => voice(osc, { waves: ["triangle"], d: 10, s: 0, r: 5 })), ...on(0, 1, 2));

            const phases = [0, 0, 0];

            scene.run(0, length, fast, (p, ms) => {
                const depth = 7 * Math.exp(-ms / 350);

                return keys.map((key, osc) => {
                    phases[osc] += hz(key) * 3.5 * fast / 1000;
                    return bend(osc, key + depth * sine(phases[osc]));
                });
            });

            scene.at(length, ...off(0, 1, 2));
            return length + 100;
        }
    },

    // NB: Writing TEST to an oscillator at a steady rate resets its phase every time, which is hard
    // sync from a clock the chip doesn't have. The pitch of what you hear is the reset rate (the
    // fundamental, ~125Hz and sliding up), and the oscillator's own frequency, swept far above it,
    // moves the formant. The 50Hz minimum for a tracker would limit this to a 25Hz buzz.
    {
        name: "formant sync",
        play: scene => {
            const length = 1400;

            scene.at(0, ...clean(), ...voice(0, { waves: ["saw"], s: 15, r: 2 }), bend(0, 60), ...on(0));

            scene.run(0, length, 2, p => bend(0, p < 0.5 ? lerp(58, 104, p / 0.5) : lerp(104, 66, (p - 0.5) / 0.5)));

            for (let ms = 0; ms < length;)
            {
                scene.at(ms, new TestEvent(0, 0, true));
                scene.at(ms + fast, new TestEvent(0, 0, false));
                ms += lerp(8, 4.5, (ms / length) ** 1.5);
            }

            scene.at(length, ...off(0));
            return length + 100;
        }
    },

    // NB: A one voice talkbox. A saw (plus a sub triangle that skips the filter) through a narrow, ringing
    // band pass whose cutoff glides between formant positions, fast enough that the vowels run into
    // each other. Something between "yoi yoi" and a dying robot.
    {
        name: "yoi yoi",
        play: scene => {
            scene.at(0,
                ...clean(),
                new FilterBandPassEvent(0, true),
                new FilterResonanceEvent(0, nib(14)),
                ...voice(0, { waves: ["saw"], s: 15, r: 2, filter: true }),
                ...voice(1, { waves: ["triangle"], s: 11, r: 2 }),
                ...on(0, 1)
            );

            const formants = [18, 52, 96, 52, 34, 100, 18, 70, 24];
            const vowel = 135;
            const length = formants.length * vowel;

            scene.run(0, length, 1, (p, ms) => {
                const position = ms / vowel;
                const index = Math.min(formants.length - 2, Math.floor(position));
                const t = Math.min(1, position - index);
                const smooth = t * t * (3 - 2 * t);

                return [
                    new FilterCutoffEvent(0, Math.round(lerp(formants[index], formants[index + 1], smooth))),
                    ...bendAll(41 + sine(ms / 1000 * 5.5) * 0.25 + (index % 3 === 1 ? 2 : 0), [0, -12])
                ];
            });

            scene.at(length, ...off(0, 1));
            return length + 100;
        }
    },

    // NB: Three sawtooths fanning out from unison, each with its own slow drift, while a low pass
    // opens and then slams shut. The easy way to a trance supersaw, on a chip with three voices.
    {
        name: "supersaw swarm",
        play: scene => {
            const length = 1600;

            scene.at(0,
                ...clean(),
                new FilterLowPassEvent(0, true),
                new FilterResonanceEvent(0, nib(6)),
                ...[0, 1, 2].flatMap(osc => voice(osc, { waves: ["saw"], s: 15, r: 3, filter: true })),
                ...on(0, 1, 2)
            );

            scene.run(0, length, 2, (p, ms) => {
                const spread = 0.55 * Math.min(1, p / 0.7) ** 1.5;
                const drift = (rate: number, offset: number) => sine(ms / 1000 * rate + offset) * 0.07;
                const cutoff = p < 0.8 ? lerp(10, 112, (p / 0.8) ** 1.3) : lerp(112, 6, ((p - 0.8) / 0.2) ** 0.5);

                return [
                    new FilterCutoffEvent(0, Math.round(cutoff)),
                    bend(0, 43 - spread + drift(0.7, 0)),
                    bend(1, 43 + drift(1.1, 0.3)),
                    bend(2, 43 + spread + drift(0.9, 0.6))
                ];
            });

            scene.at(length, ...off(0, 1, 2));
            return length + 150;
        }
    },

    // NB: One oscillator flipped between sawtooth, pulse and triangle every few hundred microseconds, so
    // the ear hears a hybrid of all three. The ratio between them is the "wavetable position", which
    // is swept across the note. There is no real way to do this at tracker rates, the whole cycle
    // here is 2ms, which is already 40 times faster than a frame.
    {
        name: "wave morph",
        play: scene => {
            const length = 1500;
            const cycle = 2;

            scene.at(0, ...clean(), ...voice(0, { waves: ["saw"], s: 15, r: 2, pw: 0x20 }), bend(0, 46), ...on(0));

            for (let ms = 0; ms < length; ms += cycle)
            {
                const p = ms / length;
                const sweep = p < 0.5 ? p / 0.5 : 1 - (p - 0.5) / 0.5;

                // NB: Ticks of 0.25ms, the pulse gets whatever the saw and triangle leave
                const saw = Math.round(lerp(1.25, 0.25, sweep) / fast) * fast;
                const triangle = Math.round(lerp(0.25, 0.75, sweep) / fast) * fast;

                scene.at(ms, ...wave(0, "saw"));
                scene.at(ms + saw, ...wave(0, "pulse"));
                scene.at(ms + saw + (cycle - saw - triangle) / 2, ...wave(0, "triangle"));
            }

            scene.run(0, length, 5, p => bend(0, 46 + Math.sin(p * Math.PI) * 7));
            scene.at(length, ...off(0));
            return length + 100;
        }
    },

    // NB: Chord stabs on a single voice. Each plays a 7th chord by stepping between its four notes
    // every half millisecond (2kHz, so the arpeggio is itself a tone), with a pulse width sweep and
    // a plucked decay, over a triangle bass. Cm9 - Ab - Bb - G, at 120bpm dotted eighths. A frame
    // based tracker needs all four of these voices to do this, and it would clearly be an arpeggio.
    {
        name: "stab bank",
        play: scene => {
            scene.at(0,
                ...clean(),
                ...voice(0, { waves: ["pulse"], d: 7, s: 0, r: 2 }),
                ...voice(1, { waves: ["triangle"], d: 9, s: 0, r: 2 })
            );

            const stabs = [
                { root: 48, notes: [0, 3, 7, 14] },
                { root: 44, notes: [0, 4, 7, 11] },
                { root: 46, notes: [0, 4, 7, 10] },
                { root: 43, notes: [0, 3, 7, 10] }
            ];

            const spacing = 375;
            const length = 200;

            stabs.forEach(({ root, notes }, i) => {
                const start = i * spacing;
                let step = 0;

                scene.at(start, bend(1, root - 12), ...on(0, 1));

                scene.run(start, start + length, 0.5, (p) => [
                    bend(0, root + 12 + notes[step++ % notes.length]),
                    new PulseWidthEvent(0, 0, Math.round(lerp(0x50, 0x16, p)))
                ]);

                scene.at(start + length, ...off(0, 1));
            });

            return (stabs.length - 1) * spacing + length + 150;
        }
    },

    // NB: Reese-style neuro bass. A detuned saw pair for the beating, one of them hard synced to the
    // (muted) third oscillator, which is itself dragged through two octaves by an LFO that speeds up,
    // so the sync timbre writhes. A resonant low pass wobbles over the top.
    {
        name: "neuro growl",
        play: scene => {
            const length = 1700;

            scene.at(0,
                ...clean(),
                new Oscillator3MuteEvent(0, true),
                new FilterLowPassEvent(0, true),
                new FilterResonanceEvent(0, nib(9)),
                ...voice(0, { waves: ["saw"], s: 15, r: 3, filter: true }),
                ...voice(1, { waves: ["saw"], s: 15, r: 3, filter: true }),
                ...voice(2, { waves: ["triangle"] }),
                new SyncEvent(0, 0, true),
                ...on(0, 1, 2)
            );

            let lfo = 0;
            let wobble = 0;

            scene.run(0, length, 1, (p) => {
                lfo += lerp(2.5, 11, p) / 1000;
                wobble += lerp(3, 6, p) / 1000;

                return [
                    bend(0, 28),
                    bend(1, 28.22),
                    bend(2, 28 + 12 + 12 * sine(lfo)),
                    new FilterCutoffEvent(0, Math.round(46 + 40 * sine(wobble)))
                ];
            });

            scene.at(length, ...off(0, 1, 2));
            return length + 150;
        }
    },

    // NB: A build and a drop. Noise through a high pass with the cutoff sweeping up, gated by a
    // tremolo written into the main volume, that starts as straight eighth notes and accelerates
    // all the way up to audio rate, turning rhythm into pitch (and a tone you can hear climbing).
    // Then a triangle kick and noise crack on the drop. The sidechain of the 90s, a bit crushed.
    {
        name: "riser",
        play: scene => {
            const length = 2000;

            scene.at(0,
                ...clean(),
                new FilterHighPassEvent(0, true),
                new FilterResonanceEvent(0, nib(10)),
                ...voice(0, { waves: ["noise"], s: 15, r: 0, filter: true }),
                bend(0, 92),
                ...on(0)
            );

            let phase = 0;

            scene.run(0, length, fast, (p, ms) => {
                phase += 4 * 150 ** p * fast / 1000;

                const gate = new MainVolumeEvent(0, nib(Math.round(7.5 + 7.5 * Math.sign(sine(phase)) * 0.99)));

                // NB: The tremolo needs the full event rate, the sweeps don't
                return ms % 1 === 0
                    ? [gate, new FilterCutoffEvent(0, Math.round(lerp(0, 125, p ** 1.7))), bend(0, lerp(92, 112, p))]
                    : gate;
            });

            scene.at(length, new MainVolumeEvent(0, 127), new FilterHighPassEvent(0, false), ...off(0));
            scene.at(length + fast,
                ...voice(0, { waves: ["noise"], d: 8, s: 0, r: 0 }),
                bend(0, 96),
                ...voice(1, { waves: ["triangle"], d: 7, s: 0, r: 0 }),
                bend(1, 60),
                ...on(0, 1)
            );

            scene.run(length + fast, length + 180, 1, p => bend(1, lerp(60, 22, p ** 0.4)));
            scene.at(length + 400, ...off(0, 1));

            return length + 400 + 100;
        }
    }

];

export default renderEffects(effects, { ppqn, gap: 450 });
