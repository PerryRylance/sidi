import { ControllerEvent, File, SetTempoEvent, NoteOnEvent } from "@perry-rylance/midi";
import ContinuousController from "./ContinuousController";
import { Pal } from "./ClockFrequencyHz";
import MidiInterpreter from "./MidiInterpreter";
import SidChipAdapter from "./SidChipAdapter";

// NB: Where, in samples, each event of a track falls. Every delta is rounded to a whole number of samples,
// but against a running ideal (unrounded) position, so the rounding can't accumulate into audible drift
// over a long file. A class of its own because two things walk the track - Processor.process(), playing
// it, and Processor.scanAhead(), looking for what's coming - and they have to agree to the sample.
class Timeline
{
    bpm: number = 120;

    private idealElapsedSeconds: number = 0;
    private roundedElapsedSamples: number = 0;

    constructor(private ticksPerQuarterNote: number, private sampleRate: number) {}

    /** Moves on by `delta` ticks at the current tempo. Returns how many samples that came to. */
    advance(delta: number): number
    {
        const totalBeats = delta / this.ticksPerQuarterNote;
        const secondsPerBeat = 60 / this.bpm;

        this.idealElapsedSeconds += totalBeats * secondsPerBeat;

        const newRoundedElapsedSamples = Math.round(this.idealElapsedSeconds * this.sampleRate);
        const samples = newRoundedElapsedSamples - this.roundedElapsedSamples;

        this.roundedElapsedSamples = newRoundedElapsedSamples;

        return samples;
    }
}

export default class Processor
{
    // NB: How long a note on's priming values are held before the patch's real envelope replaces
    // them (see MidiInterpreter.processNoteOn and releaseAdsrHold). Matches sidi-vst's
    // AdsrWorkaroundEngine::holdDurationMs and the MIDIbox SID manual's documented ADSR-bug
    // workaround duration. See clockRespectingPendingReleases, which splits whatever clocking span
    // it's given so the release always lands on its exact sample.
    private static readonly holdDurationMs = 30;

    // NB: How far ahead of a note on its voice is hard restarted - see MidiInterpreter.beginHardRestart
    // for what that is and why. The envelope's rate counter can take 33.3ms (32768 cycles at the PAL
    // clock) to come round to the restart's fast release, which then takes up to another 6ms to run
    // the envelope down to nothing. Matches sidi-vst's AdsrWorkaroundEngine::hardRestartMs, which
    // has to delay everything it plays by this long to get the same head start. Here the whole file
    // is to hand, so it's a matter of looking ahead (see scanAhead) and nothing is delayed.
    private static readonly hardRestartMs = 40;

    private buffer: Int16Array = new Int16Array();
    private interpreter: MidiInterpreter;
    private nextEventIndex: number = 0;
    private accumulatedDeltaSamples: number = 0;

    private readonly timeline: Timeline;
    private currentEventTotalSamples: number | null = null;

    // NB: ADSR-workaround hold scheduling - see clockRespectingPendingReleases. totalSamplesClocked
    // is a plain monotonic count of every sample ever handed to sid.clock(), independent of the
    // tempo-based bookkeeping above, since a hold's ~30ms is real wall-clock time, not musical time.
    private readonly holdSamples: number;
    private releaseAtSample: Array<number | null> = [null, null, null];
    private totalSamplesClocked: number = 0;

    // NB: Hard restart scheduling - see scanAhead, which fills pendingRestarts (in sample order) by
    // walking the track ahead of playback, with a timeline of its own and its own idea of whether the
    // workaround is on (playback's, in the interpreter, is that many events behind). scanSample is
    // where the last event scanned falls; scanLastNoteOnSample is the same for each voice's last note on.
    private readonly restartSamples: number;
    private pendingRestarts: Array<{ sample: number, channel: number }> = [];
    private readonly scanTimeline: Timeline;
    private scanIndex: number = 0;
    private scanSample: number = 0;
    private scanGlobalEnabled: boolean = false;
    private scanChannelEnabled: boolean[] = [false, false, false];
    private scanLastNoteOnSample: Array<number | null> = [null, null, null];
    private looping: boolean = false;

    constructor(
        // NB: Insists on SidChipAdapter, not the plain SID interface it also satisfies - so its
        // known power-on defaults (see SidChipAdapter.DEFAULT_*) can be passed to MidiInterpreter
        // explicitly, rather than guessed at via the chip's own unreliable read() (see SidChipAdapter).
        private sid: SidChipAdapter,
        private midi: File,
        private sampleRate: number = 44100,
        private clockFrequencyHz: number = Pal,
    )
    {
        if(midi.tracks.length !== 1)
            throw new Error("Expected only 1 track");

        this.interpreter = new MidiInterpreter(
            this.sid,
            this.clockFrequencyHz,
            SidChipAdapter.DEFAULT_CONTROL_REGISTER,
            SidChipAdapter.DEFAULT_SUSTAIN_RELEASE,
            SidChipAdapter.DEFAULT_FILTER_MODE_VOLUME,
            this.sampleRate,
        );

        this.holdSamples = Math.round(Processor.holdDurationMs / 1000 * this.sampleRate);
        this.restartSamples = Math.round(Processor.hardRestartMs / 1000 * this.sampleRate);

        this.timeline = new Timeline(this.midi.resolution.ticksPerQuarterNote, this.sampleRate);
        this.scanTimeline = new Timeline(this.midi.resolution.ticksPerQuarterNote, this.sampleRate);
    }

    // NB: Lets callers (eg. tests, or UI wanting to display live ADSR-workaround state) inspect the
    // interpreter without Processor having to duplicate its getters.
    getInterpreter(): MidiInterpreter
    {
        return this.interpreter;
    }

    // NB: Called potentially many times for the same event (see the split-buffer branch in
    // process(), which revisits the current event across calls without advancing nextEventIndex) -
    // memoized per-event via currentEventTotalSamples so the timeline only moves on once per event,
    // not once per call.
    private getNumSamplesFromDelta(delta: number): number
    {
        if (this.currentEventTotalSamples === null)
            this.currentEventTotalSamples = this.timeline.advance(delta);

        return this.currentEventTotalSamples;
    }

    // NB: Walks the track ahead of playback, as far as the first event beyond untilSample, scheduling
    // a hard restart (see MidiInterpreter.beginHardRestart) restartSamples ahead of every note on
    // that'll be played with the workaround on. Called before anything is clocked, with untilSample
    // restartSamples beyond the end of what's about to be - so a restart is always scheduled before
    // the clock reaches it.
    //
    // A note on gets no restart if its voice's previous note on is less than restartSamples before
    // it: the restart would land on or before that note, cutting it off as (or before) it started,
    // to no purpose. It goes ahead as it would have without one, primed and held. Nor is there one
    // to be had before the start of the file - a note in its first restartSamples gets what room
    // there is.
    private scanAhead(untilSample: number): void
    {
        const events = this.midi.tracks[0].events;
        let eventsSinceLastAdvance = 0;

        while (this.scanSample <= untilSample)
        {
            if (this.scanIndex >= events.length)
            {
                // NB: The guard is against a looping track with no length, which never gets anywhere
                if (!this.looping || eventsSinceLastAdvance >= events.length)
                    break;

                this.scanIndex = 0;
            }

            const event = events[this.scanIndex++];
            const samples = this.scanTimeline.advance(event.delta);

            this.scanSample += samples;
            eventsSinceLastAdvance = samples > 0 ? 0 : eventsSinceLastAdvance + 1;

            if (event instanceof SetTempoEvent)
                this.scanTimeline.bpm = event.bpm;
            else if (event instanceof ControllerEvent)
            {
                // NB: As MidiInterpreter.processController has them - global on any channel
                if (Number(event.controller) === ContinuousController.AdsrWorkaroundGlobal)
                    this.scanGlobalEnabled = event.value >= 64;
                else if (Number(event.controller) === ContinuousController.AdsrWorkaroundChannel && event.channel <= 2)
                    this.scanChannelEnabled[event.channel] = event.value >= 64;
            }
            else if (event instanceof NoteOnEvent && event.channel <= 2)
            {
                const restartAt = Math.max(this.scanSample - this.restartSamples, 0);
                const lastNoteOn = this.scanLastNoteOnSample[event.channel];

                if (this.scanGlobalEnabled
                    && this.scanChannelEnabled[event.channel]
                    && restartAt < this.scanSample
                    && (lastNoteOn === null || lastNoteOn < restartAt))
                    this.pendingRestarts.push({ sample: restartAt, channel: event.channel });

                this.scanLastNoteOnSample[event.channel] = this.scanSample;
            }
        }
    }

    private clockAndWrite(buffer: Int16Array, outputStart: number, numSamples: number): void
    {
        this.interpreter.flush();
        this.sid.clock(this.buffer, numSamples);

        buffer.set(this.buffer.subarray(0, numSamples), outputStart);

        this.totalSamplesClocked += numSamples;
    }

    // NB: Clocks exactly numSamples into buffer starting at outputStart, but never crosses the
    // scheduled sample of a pending ADSR-workaround hold-release (see releaseAtSample, armed by
    // process() below) or hard restart (see pendingRestarts, filled by scanAhead) in a single
    // clockAndWrite() call - splits into as many sub-chunks as needed so each fires at the exact
    // sample it was scheduled for, then keeps clocking until the full numSamples requested has been
    // produced. Mirrors sidi-vst's AdsrWorkaroundEngine runEventLoop's mid-range splicing, but
    // simpler: since events here are already processed one at a time (not pre-sorted into a batch),
    // a release armed moments ago is picked up on the very next chunk without needing to
    // retroactively splice anything.
    //
    // NB: Both fire before any event that falls on the same sample is processed. For a hard restart
    // that's what lets it get in ahead of the previous note's note off, when that comes later.
    private clockRespectingPendingReleases(buffer: Int16Array, outputStart: number, numSamples: number): void
    {
        let clocked = 0;

        this.scanAhead(this.totalSamplesClocked + numSamples + this.restartSamples);

        while (true)
        {
            // NB: Whatever is due now, before clocking any further - a hold's release first, so that
            // a hard restart due on the same sample has the last word on the envelope registers
            for (let channel = 0; channel < 3; channel++)
            {
                if (this.releaseAtSample[channel] === this.totalSamplesClocked)
                {
                    this.interpreter.releaseAdsrHold(channel);
                    this.releaseAtSample[channel] = null;
                }
            }

            while (this.pendingRestarts.length && this.pendingRestarts[0].sample <= this.totalSamplesClocked)
                this.interpreter.beginHardRestart(this.pendingRestarts.shift()!.channel);

            if (clocked >= numSamples)
                break;

            let chunk = numSamples - clocked;

            for (let channel = 0; channel < 3; channel++)
            {
                const releaseAt = this.releaseAtSample[channel];
                if (releaseAt === null)
                    continue;

                const samplesUntilRelease = releaseAt - this.totalSamplesClocked;
                if (samplesUntilRelease > 0 && samplesUntilRelease < chunk)
                    chunk = samplesUntilRelease;
            }

            if (this.pendingRestarts.length)
                chunk = Math.min(chunk, this.pendingRestarts[0].sample - this.totalSamplesClocked);

            this.clockAndWrite(buffer, outputStart + clocked, chunk);

            clocked += chunk;
        }
    }

    process(buffer: Int16Array, size?: number, loop: boolean = false): number
    {
        if(!size)
            size = buffer.length;

        if(size > this.buffer.length)
            this.buffer = new Int16Array(size);

        // NB: Whether the track comes round again decides what scanAhead finds beyond its end
        this.looping = loop;

        const track = this.midi.tracks[0];

        if(this.nextEventIndex >= track.events.length)
            return 0;

        let numSamplesWritten = 0;

        while(this.nextEventIndex < track.events.length)
        {
            // NB: Once the buffer is exactly full, stop - don't fall through to processing (and
            // timing-skipping) further events. With loop=false this was masked by nextEventIndex
            // eventually exceeding track.events.length; with loop=true nextEventIndex only ever
            // wraps via modulo, so without this check the loop never terminates.
            if(numSamplesWritten >= size)
                break;

            const event = track.events[this.nextEventIndex];
            const remainingDeltaSamples = this.getNumSamplesFromDelta(event.delta) - this.accumulatedDeltaSamples;
            const remainingBufferSamples = size - numSamplesWritten;

            if(remainingDeltaSamples > 0 && remainingBufferSamples > 0)
            {
                if(remainingDeltaSamples > remainingBufferSamples)
                {
                    this.accumulatedDeltaSamples += remainingBufferSamples;

                    // NB: Write remainingBufferSamples samples to internal buffer, copy remainingBufferSamples samples into external buffer starting from numSamplesWritten
                    this.clockRespectingPendingReleases(buffer, numSamplesWritten, remainingBufferSamples);

                    numSamplesWritten += remainingBufferSamples;

                    // NB: Don't advance to the next event
                    break;
                }
                else
                {
                    this.accumulatedDeltaSamples = 0;

                    this.clockRespectingPendingReleases(buffer, numSamplesWritten, remainingDeltaSamples);

                    numSamplesWritten += remainingDeltaSamples;
                }
            }

            if (event instanceof SetTempoEvent)
                this.timeline.bpm = event.bpm;
            else
            {
                this.interpreter.process(event);

                // NB: This note on may have just armed a hold (see MidiInterpreter's ADSR priming
                // logic) - schedule its release exactly holdSamples of real sample-time from now.
                // Always overwrites any previous schedule for this channel, which is correct for a
                // retrigger while a hold is still pending (see MidiInterpreter.processNoteOn) - the
                // old schedule is superseded, not additive.
                if (event instanceof NoteOnEvent && event.channel <= 2 && this.interpreter.hasPendingAdsrRelease(event.channel))
                    this.releaseAtSample[event.channel] = this.totalSamplesClocked + this.holdSamples;
            }

            this.currentEventTotalSamples = null;

            if(loop)
                this.nextEventIndex = (this.nextEventIndex + 1) % track.events.length;
            else
                this.nextEventIndex++;
        }

        return numSamplesWritten;
    }
}
