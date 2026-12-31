import { Event, ControlEvent, MetaEvent, NoteOnEvent, NoteOffEvent, ControllerEvent, SysExEvent, PitchWheelEvent } from "@perry-rylance/midi";
import { SID } from "../compiled/libresidfp";
import { Pal } from "./ClockFrequencyHz";
import ContinuousController from "./ContinuousController";
import { getFrequencyRegisterFromMidiPitch } from "./Frequency";

const { FrequencyLow, FrequencyMid, FrequencyHigh, Attack, Decay, PulseWidth, Release, Sustain, Tri, Saw, Pulse, Noise, Gate, Sync, Ring, Test, FilterCutoff, FilterResonance, FilterEnable, FilterLowPass, FilterBandPass, FilterHighPass, Oscillator3Mute, MainVolume, AdsrWorkaroundGlobal, AdsrWorkaroundChannel, Reset } = ContinuousController;

export default class MidiInterpreter
{
    private attackDecay: Uint8Array = new Uint8Array(3);
    private sustainRelease: Uint8Array = new Uint8Array(3);
    // NB: What Reset restores sustain/release to - the caller's power-on value, see the constructor
    private readonly defaultSustainRelease: number;
    private controlRegister: Uint8Array = new Uint8Array(3);
    // NB: See flush() - the control register packs waveform select bits alongside gate/sync/ring/
    // test, but a MIDI voice change typically arrives as several same-tick CC events (eg. Noise off
    // then Tri on). Writing each one straight to the chip means the chip briefly, but really, sees an
    // all-zero waveform selection mid-change - and reSIDfp's WaveformGenerator::writeCONTROL_REG
    // faithfully treats that as the real "floating DAC input" hardware state, arming a ~55-800k-cycle
    // fade timer that later corrupts whatever's actually playing when it expires. Deferring the write
    // until the value has settled avoids ever exposing that transient state to the chip.
    private controlRegisterDirty: boolean[] = [false, false, false];
    private lastPressedKey: Array<number | null> = [null, null, null];
    private filterResonanceSelect: number = 0;
    private filterModeVolumeSelect: number = 0;

    private adsrWorkaroundGlobalEnabled: boolean = false;
    private adsrWorkaroundChannelEnabled: boolean[] = [false, false, false];
    private pendingAdsrRelease: boolean[] = [false, false, false];
    private hardRestartActive: boolean[] = [false, false, false];

    private rpnMsb: Uint8Array = new Uint8Array([127, 127, 127]);
    private rpnLsb: Uint8Array = new Uint8Array([127, 127, 127]);
    private maxBendSemitones: Uint8Array = new Uint8Array([2, 2, 2]);
    private pitchBendAmount: Float32Array = new Float32Array(3);

    // NB: Direct frequency control (see ContinuousController.FrequencyLow/Mid/High). frequencyRegister
    // shadows what each oscillator's frequency registers hold, or are about to: a controller replaces
    // its own bits of it, and frequencyDirtyBits notes which bits those were. Nothing is written until
    // flush(), for two reasons. The controllers that make up one frequency arrive one at a time, and
    // writing as each arrived would put frequencies on the chip that nobody asked for. And it makes
    // the outcome the same whatever order the events of one tick arrive in - a note on or pitch wheel
    // in that tick (see updateFrequency) fills in only the bits no controller has set, before or
    // after it. A VST3 host doesn't keep that order, so sidi-vst can't depend on it, and so neither
    // can this.
    private frequencyRegister: Uint16Array = new Uint16Array(3);
    private frequencyDirtyBits: Uint16Array = new Uint16Array(3);

    constructor(
        private sid: SID,
        private clockFrequencyHz: number = Pal,
        initialControlRegister: number = 0,
        initialSustainRelease: number = 0,
        initialFilterModeVolumeSelect: number = 0,
        private pcmFrequencyHz: number = 44100,
    )
    {
        this.sid.setSamplingParameters(this.clockFrequencyHz, 0, this.pcmFrequencyHz);

        // NB: Seed our shadow copies from explicit values rather than the chip itself - write-only
        // SID registers share a single external data bus, so reading one back after some other,
        // later register write (eg. SidChipAdapter's main volume write) returns that later write's
        // value, not what's actually at the address being read. Callers wrapping an adapter that
        // applies its own power-on defaults (eg. SidChipAdapter) should pass those values in here.
        this.defaultSustainRelease = initialSustainRelease;

        for (let channel = 0; channel < 3; channel++)
        {
            this.controlRegister[channel] = initialControlRegister;
            this.sustainRelease[channel] = initialSustainRelease;
        }

        // NB: Same reasoning as above - $18 packs filter mode select bits alongside the main volume
        // nibble, and SidChipAdapter's power-on default (full volume, no filter mode) must be known
        // here too, or the first FilterLowPass/BandPass/HighPass/Oscillator3Mute/MainVolume CC would
        // read-modify-write against a stale all-zero shadow and stomp the volume nibble to silence.
        this.filterModeVolumeSelect = initialFilterModeVolumeSelect;
    }

    private getExtrapolatedBitValue(value: number, inBits: number, outBits: number)
    {
        const maxIn = (1 << inBits) - 1;
        const maxOut = (1 << outBits) - 1;

        if (maxIn <= 0) return 0;

        return Math.round((value / maxIn) * maxOut);
    }

    // NB: Sets the frequency from the note being played and its pitch bend. This is what a note on
    // or a pitch wheel does, and how they take the frequency back from one set directly: by simply
    // writing over it. The exception is a direct frequency in the same tick, which is still waiting
    // on flush() - the bits it set are kept, so it wins that tick whichever of the two came first.
    private updateFrequency(channel: number): void
    {
        const key = this.lastPressedKey[channel];
        if (key === null) return;

        const bendAmount = this.pitchBendAmount[channel];
        const bendRange = this.maxBendSemitones[channel];
        const bentKey = key + (bendAmount * bendRange);

        const dirtyBits = this.frequencyDirtyBits[channel];
        const fromKey = getFrequencyRegisterFromMidiPitch(bentKey, this.clockFrequencyHz);

        this.frequencyRegister[channel] = (fromKey & ~dirtyBits) | (this.frequencyRegister[channel] & dirtyBits);

        // NB: Written now if nothing's waiting, as it always has been. Otherwise flush() writes it.
        if (!dirtyBits)
            this.writeFrequency(channel);
    }

    private writeFrequency(channel: number): void
    {
        const offset = channel * 7;
        const registerValue = this.frequencyRegister[channel];

        this.sid.write(offset + 0, registerValue & 0xFF);
        this.sid.write(offset + 1, (registerValue >> 8) & 0xFF);
    }

    private processNoteOn(event: NoteOnEvent): void
    {
        if(event.channel > 2)
            return;

        // NB: Number() because event.key is a callable accessor, a distinct function object per event -
        // storing it as-is would make the === in processNoteOff never match (see also processController)
        this.lastPressedKey[event.channel] = Number(event.key);
        this.updateFrequency(event.channel);

        const offset = event.channel * 7;

        // NB: The real SID's envelope rate counter never resets between notes (the
        // "ADSR bug" - see the MIDIbox SID manual's drum section and
        // https://csdb.dk/forums/?roomid=14&topicid=159900), so attack timing after
        // a bare GATE edge can jitter by up to ~30ms depending on where that counter
        // already was. TEST does NOT touch the envelope generator at all (confirmed
        // in that thread by someone who's read reSIDfp's ADSR implementation) - it
        // only resets the waveform generator, so it buys nothing for the bug and
        // only risks an audible click. Mirrors sidi-vst's MidiInterpreter.cpp.
        const useAdsrWorkaround = this.adsrWorkaroundGlobalEnabled && this.adsrWorkaroundChannelEnabled[event.channel];

        if (useAdsrWorkaround)
        {
            this.pendingAdsrRelease[event.channel] = true;

            // NB: Zeroing the whole control register guarantees a real 0->1 GATE
            // edge below (see the "already gated" comment in the non-workaround
            // branch - the same problem applies here), and priming attack=0/
            // sustain=max on top of that clean edge makes the rate counter
            // recapture near-instantly instead of jittering.
            this.sid.write(offset + 4, 0x00);

            // NB: GATE alone starts the envelope (reSIDfp's EnvelopeGenerator knows
            // nothing about TEST), so without this the patch's real attack/decay
            // would run to completion silently, and releasing the hold later would
            // only ever reveal whatever's left of the envelope by then (eg. a kick
            // with its punch already decayed away). Forcing attack=0, sustain=max
            // here races the envelope to full peak and parks it there well within
            // the hold, regardless of the patch's real values; releaseAdsrHold()
            // swaps those real values back in once the hold elapses, so the
            // audible decay starts fresh from peak, exactly on time.
            this.sid.write(offset + 5, 0x00);
            this.sid.write(offset + 6, 0xF0);
        }
        else if (this.hardRestartActive[event.channel])
        {
            // NB: Hard restarted for a note that then arrived with the workaround off (it was turned
            // off in between). The restart left the gate off, so there's a clean edge to be had below,
            // but its envelope values have to make way for the patch's real ones here, since nothing
            // is going to release a hold.
            this.sid.write(offset + 5, this.attackDecay[event.channel]);
            this.sid.write(offset + 6, this.sustainRelease[event.channel]);
        }
        else if (this.controlRegister[event.channel] & 0x01)
        {
            // NB: The envelope generator only (re)starts on a 0->1 GATE transition
            // (see reSIDfp's EnvelopeGenerator::writeCONTROL_REG). When several
            // percussive hits share one voice - the classic C64 trick of keeping
            // one oscillator free for drums - a new hit can arrive before the
            // previous one's note off, leaving GATE already high; writing 1 again
            // would be a no-op at the chip level and the hit would silently fail
            // to retrigger. Forcing GATE low first guarantees a real edge every
            // time, regardless of what the incoming note on/off pairing did. The
            // workaround branch above already gets this for free from its own
            // zero-write, so this only runs when that branch didn't.
            this.sid.write(offset + 4, this.controlRegister[event.channel] & ~0x01);
        }

        this.hardRestartActive[event.channel] = false;

        this.controlRegister[event.channel] |= 0x01;
        this.sid.write(offset + 4, this.controlRegister[event.channel]);
        this.controlRegisterDirty[event.channel] = false;
    }

    private processPitchWheel(event: PitchWheelEvent): void
    {
        if(event.channel > 2)
            return;

        this.pitchBendAmount[event.channel] = event.amount;
        this.updateFrequency(event.channel);
    }

    private processNoteOff(event: NoteOffEvent): void
    {
        if(event.channel > 2)
            return;

        if (this.lastPressedKey[event.channel] === Number(event.key))
        {
            const offset = event.channel * 7;
            this.controlRegister[event.channel] &= ~0x01;

            // NB: A hard restart got here first (see beginHardRestart) - the gate is already off,
            // and the note is on its way out faster than its own release would take it. There's
            // nothing left to write.
            if (this.hardRestartActive[event.channel])
            {
                this.lastPressedKey[event.channel] = null;
                return;
            }

            // NB: A note off arriving mid-hold (before releaseAdsrHold's ~30ms hold
            // has elapsed) must not release using the priming ADSR values still
            // sitting in the registers (see processNoteOn) - restore the patch's
            // real values so GATE's fall uses the intended release rate.
            if (this.pendingAdsrRelease[event.channel])
            {
                this.sid.write(offset + 5, this.attackDecay[event.channel]);
                this.sid.write(offset + 6, this.sustainRelease[event.channel]);

                this.pendingAdsrRelease[event.channel] = false;
            }

            this.sid.write(offset + 4, this.controlRegister[event.channel]);
            this.controlRegisterDirty[event.channel] = false;
            this.lastPressedKey[event.channel] = null;
        }
    }

    // NB: True after processNoteOn primed the ADSR registers to attack=0/sustain=max on channel
    // (see processNoteOn) and until releaseAdsrHold(channel) - or a subsequent note off - clears
    // it. The scheduling layer (Processor) polls this right after feeding a note on through
    // process() to know whether to schedule a releaseAdsrHold() call ~30ms of sample-time later.
    // Mirrors sidi-vst's MidiInterpreter::hasPendingAdsrRelease.
    hasPendingAdsrRelease(channel: number): boolean
    {
        return this.pendingAdsrRelease[channel];
    }

    // NB: Restores the patch's real ATTACK_DECAY/SUSTAIN_RELEASE values in place of processNoteOn's
    // priming ones - the "fully controlled, audible moment" once the ~30ms hold has given the
    // envelope's rate counter time to recapture (see processNoteOn and
    // https://csdb.dk/forums/?roomid=14&topicid=159900). GATE is left alone throughout - there's
    // no TEST bit involved to release. No-op if there's no pending hold on this channel (eg. it
    // was already cleared by a note off). Mirrors sidi-vst's MidiInterpreter::releaseAdsrHold.
    releaseAdsrHold(channel: number): void
    {
        if (!this.pendingAdsrRelease[channel])
            return;

        const offset = channel * 7;

        this.sid.write(offset + 5, this.attackDecay[channel]);
        this.sid.write(offset + 6, this.sustainRelease[channel]);

        this.pendingAdsrRelease[channel] = false;
    }

    // NB: The other half of the workaround, and the half that actually deals with the ADSR bug.
    // The envelope steps whenever a 15-bit rate counter reaches the period of the rate in force,
    // and nothing ever resets that counter. A note on that switches from a slow rate (a long decay
    // or release, so a long period) to a fast attack usually finds the counter already past the new
    // period, so it has to run all the way round - 32768 cycles, ~33ms - before the envelope moves
    // at all. Nothing done at the note on can avoid that, including processNoteOn's priming, which
    // is itself a switch to a fast rate.
    //
    // So the switch is made early instead, here: gate off, and attack/decay and sustain/release
    // of zero - the fastest rates there are. However long the counter then takes to come round, by
    // the time the note on arrives (the scheduling layer calls this ~40ms ahead of it - see
    // Processor) the envelope has run down to nothing and the counter is ticking over on the
    // shortest period, where an attack takes hold at once. The cost is whatever was left of the
    // previous note, which is cut off that much early.
    //
    // Until that note on, the envelope registers belong to the restart: changes to the patch's
    // envelope are noted but not written (see processController), and a note off writes nothing.
    // Mirrors sidi-vst's MidiInterpreter::beginHardRestart.
    beginHardRestart(channel: number): void
    {
        const offset = channel * 7;

        // NB: Ends any hold still pending from the previous note on. Its real values aren't
        // restored - they'd only be overwritten below.
        this.pendingAdsrRelease[channel] = false;
        this.hardRestartActive[channel] = true;

        this.controlRegister[channel] &= ~0x01;
        this.sid.write(offset + 4, this.controlRegister[channel]);
        this.controlRegisterDirty[channel] = false;

        this.sid.write(offset + 5, 0x00);
        this.sid.write(offset + 6, 0x00);
    }

    // NB: True from beginHardRestart(channel) until that channel's next note on (or reset).
    isHardRestartActive(channel: number): boolean
    {
        return this.hardRestartActive[channel];
    }

    // NB: See ContinuousController.AdsrWorkaroundGlobal/AdsrWorkaroundChannel. Global is a single
    // engine-wide flag regardless of which channel the CC arrived on; the per-channel flag only
    // has an effect while global is on. Mirrors sidi-vst's MidiInterpreter's equivalent getters.
    isAdsrWorkaroundGlobalEnabled(): boolean
    {
        return this.adsrWorkaroundGlobalEnabled;
    }

    isAdsrWorkaroundEnabledForChannel(channel: number): boolean
    {
        return this.adsrWorkaroundChannelEnabled[channel];
    }

    // NB: CC 121. Restores one oscillator to its power-on defaults. Deliberately leaves alone:
    //   - the chip-wide state (filter mode, cutoff, resonance, volume), which other oscillators share
    //   - the gate, so a reset can never cut a sounding note, and lastPressedKey with it, so that
    //     note's note off still finds its key and releases the gate (clearing the key while the gate
    //     is high would strand the note)
    // The waveform bits go through the shadow register and flush() like every other waveform change,
    // so a reset followed by a new waveform in the same tick never exposes an empty one to the chip.
    private resetOscillator(channel: number): void
    {
        const offset = channel * 7;

        this.controlRegister[channel] &= 0x01;
        this.controlRegisterDirty[channel] = true;

        // NB: Ends any pending ADSR hold or hard restart, the real (default) values replace theirs
        this.pendingAdsrRelease[channel] = false;
        this.hardRestartActive[channel] = false;
        this.attackDecay[channel] = 0;
        this.sustainRelease[channel] = this.defaultSustainRelease;
        this.sid.write(offset + 5, this.attackDecay[channel]);
        this.sid.write(offset + 6, this.sustainRelease[channel]);

        this.sid.write(offset + 2, 0);
        this.sid.write(offset + 3, 0);

        this.filterResonanceSelect &= ~(1 << channel);
        this.sid.write(0x17, this.filterResonanceSelect);

        this.rpnMsb[channel] = 127;
        this.rpnLsb[channel] = 127;
        this.maxBendSemitones[channel] = 2;
        this.pitchBendAmount[channel] = 0;

        // NB: Re-centres a note that's still sounding, no-op without one. The frequency itself isn't
        // reset - a reset never has touched it - and nor is one set directly that's waiting on flush().
        this.updateFrequency(channel);
    }

    private processController(event: ControllerEvent): void
    {
        switch(Number(event.controller))
        {
            case FilterCutoff: {
                const mapped = this.getExtrapolatedBitValue(event.value, 7, 11);
                const lo = mapped & 0x07;
                const hi = (mapped >> 3) & 0xFF;

                this.sid.write(0x15, lo);
                this.sid.write(0x16, hi);
                break;
            }

            case FilterResonance: {
                const mapped = this.getExtrapolatedBitValue(event.value, 7, 4);
                this.filterResonanceSelect = (this.filterResonanceSelect & 0x0F) | (mapped << 4);
                this.sid.write(0x17, this.filterResonanceSelect);
                break;
            }

            case FilterEnable: {
                const on = event.value >= 64;
                const mask = 1 << event.channel;
                this.filterResonanceSelect = on
                    ? (this.filterResonanceSelect | mask)
                    : (this.filterResonanceSelect & ~mask);
                this.sid.write(0x17, this.filterResonanceSelect);
                break;
            }

            case FilterLowPass:
            case FilterBandPass:
            case FilterHighPass:
            case Oscillator3Mute: {
                const on = event.value >= 64;
                const maskMap: Record<number, number> = {
                    [FilterLowPass]:  0x10,
                    [FilterBandPass]: 0x20,
                    [FilterHighPass]: 0x40,
                    [Oscillator3Mute]: 0x80,
                };
                const mask = maskMap[event.controller];
                this.filterModeVolumeSelect = on
                    ? (this.filterModeVolumeSelect | mask)
                    : (this.filterModeVolumeSelect & ~mask);
                this.sid.write(0x18, this.filterModeVolumeSelect);
                break;
            }

            case MainVolume: {
                const mapped = this.getExtrapolatedBitValue(event.value, 7, 4);
                this.filterModeVolumeSelect = (this.filterModeVolumeSelect & 0xF0) | mapped;
                this.sid.write(0x18, this.filterModeVolumeSelect);
                break;
            }

            case FrequencyLow:
            case FrequencyMid:
            case FrequencyHigh: {
                if(event.channel > 2) return;

                // NB: The high controller has only bits 14 and 15 to give, the rest of its value is ignored
                const config: Record<number, { shift: number, mask: number }> = {
                    [FrequencyLow]:  { shift: 0,  mask: 0x007F },
                    [FrequencyMid]:  { shift: 7,  mask: 0x3F80 },
                    [FrequencyHigh]: { shift: 14, mask: 0xC000 },
                };

                const { shift, mask } = config[event.controller];
                const currentVal = this.frequencyRegister[event.channel];

                // NB: Not written to the chip here - see flush() and the comment on frequencyRegister
                this.frequencyRegister[event.channel] = (currentVal & ~mask) | ((event.value << shift) & mask);
                this.frequencyDirtyBits[event.channel] |= mask;
                break;
            }

            case PulseWidth:
                if(event.channel > 2) return;

                // NB: Pulse width modulation
                const mapped = this.getExtrapolatedBitValue(event.value, 7, 12);
                const offset = event.channel * 7 + 2;
                const lo = mapped & 0xFF;
                const hi = (mapped >> 8) & 0xFF;

                this.sid.write(offset + 0, lo);
                this.sid.write(offset + 1, hi);

                break;

            case Attack:
            case Decay:
            case Sustain:
            case Release: {
                if(event.channel > 2) return;

                const mapped = this.getExtrapolatedBitValue(event.value, 7, 4);
                const config: Record<number, { array: Uint8Array, shift: number, mask: number, regOffset: number }> = {
                    [Attack]:  { array: this.attackDecay,       shift: 4, mask: 0x0F, regOffset: 5 },
                    [Decay]:   { array: this.attackDecay,       shift: 0, mask: 0xF0, regOffset: 5 },
                    [Sustain]: { array: this.sustainRelease,    shift: 4, mask: 0x0F, regOffset: 6 },
                    [Release]: { array: this.sustainRelease,    shift: 0, mask: 0xF0, regOffset: 6 },
                };

                const { array, shift, mask, regOffset } = config[event.controller];
                const address = event.channel * 7 + regOffset;
                const currentVal = array[event.channel];
                const newVal = (currentVal & mask) | (mapped << shift);

                array[event.channel] = newVal;

                // NB: During a hard restart the registers have to stay on its fastest rates (see
                // beginHardRestart). The new value is in the shadow, and reaches the chip with the
                // rest of the patch's real values after the next note on.
                if (!this.hardRestartActive[event.channel])
                    this.sid.write(address, newVal);

                break;
            }
            case Tri:
            case Saw:
            case Pulse:
            case Noise:
            case Gate:
            case Sync:
            case Ring:
            case Test: {
                if(event.channel > 2) return;

                const on = event.value >= 64;
                const maskMap: Record<number, number> = {
                    [Gate]:  0x01,
                    [Sync]:  0x02,
                    [Ring]:  0x04,
                    [Test]:  0x08,
                    [Tri]:   0x10,
                    [Saw]:   0x20,
                    [Pulse]: 0x40,
                    [Noise]: 0x80,
                };
                const mask = maskMap[event.controller];
                const currentVal = this.controlRegister[event.channel];
                const newVal = on ? (currentVal | mask) : (currentVal & ~mask);

                // NB: Not written to the chip here - see flush() and the comment on
                // controlRegisterDirty for why.
                this.controlRegister[event.channel] = newVal;
                this.controlRegisterDirty[event.channel] = true;
                break;
            }
            case AdsrWorkaroundGlobal:
                this.adsrWorkaroundGlobalEnabled = event.value >= 64;
                break;

            case AdsrWorkaroundChannel:
                if(event.channel > 2) return;
                this.adsrWorkaroundChannelEnabled[event.channel] = event.value >= 64;
                break;

            case Reset:
                // NB: The value is ignored on purpose, the spec says it should be zero but we act regardless
                if(event.channel > 2) return;
                this.resetOscillator(event.channel);
                break;

            case 101: // RPN MSB Selection
                if(event.channel > 2) return;
                this.rpnMsb[event.channel] = event.value;
                break;

            case 100: // RPN LSB Selection
                if(event.channel > 2) return;
                this.rpnLsb[event.channel] = event.value;
                break;

            case 6: // Data Entry MSB (Sets the value of the selected RPN)
                if(event.channel > 2) return;
                if (this.rpnMsb[event.channel] === 0 && this.rpnLsb[event.channel] === 0) {
                    this.maxBendSemitones[event.channel] = event.value;
                }
                break;
        }
    }

    // NB: Commits what processController deferred: any control register bits (waveform/sync/ring/test
    // - not gate, which processNoteOn and processNoteOff always write immediately for their own
    // reasons), and any frequency set directly (see frequencyRegister), as one low/high pair.
    // Must be called before any real time advance (Processor.process()'s clock() calls) - otherwise a
    // change with no accompanying note on/off at the same tick would never reach the chip.
    flush(): void
    {
        for (let channel = 0; channel < 3; channel++)
        {
            if (this.controlRegisterDirty[channel])
            {
                this.sid.write(channel * 7 + 4, this.controlRegister[channel]);
                this.controlRegisterDirty[channel] = false;
            }

            if (this.frequencyDirtyBits[channel])
            {
                this.writeFrequency(channel);
                this.frequencyDirtyBits[channel] = 0;
            }
        }
    }

    // NB: Public dispatcher mirrors sidi-vst's MidiInterpreter::process(const juce::MidiMessage&).
    process(event: Event): void
    {
        if(event instanceof ControllerEvent)
            return this.processController(event);

        if(event instanceof NoteOnEvent)
            return this.processNoteOn(event);

        if(event instanceof NoteOffEvent)
            return this.processNoteOff(event);

        if(event instanceof PitchWheelEvent)
            return this.processPitchWheel(event);
    }
}
