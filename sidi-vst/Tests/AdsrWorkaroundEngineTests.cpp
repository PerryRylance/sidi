#include "Support/FakeSidChip.h"
#include "../Source/AdsrWorkaroundEngine.h"
#include "../Source/MidiInterpreter.h"
#include "../Source/ContinuousController.h"
#include <juce_audio_basics/juce_audio_basics.h>
#include <vector>

// Covers the sample-accurate event-scheduling plumbing in AdsrWorkaroundEngine:
// the fixed delay every message is played after while the workaround is on,
// the hard restart that delay makes room for ahead of a note, and ADSR-hold-
// release scheduling, within and across blocks. See
// AdsrWorkaroundInterpretationTests.cpp for the register-write-sequence
// contract this schedules against, and AdsrWorkaroundRetriggerTests.cpp for
// what it all does to a real chip.
//
// The delay is real, constant and deliberately not reported to the host as
// latency - see the class comment in AdsrWorkaroundEngine.h.
//
// Sample rate is fixed at 44100 throughout so the constants below (delay =
// round(0.040 * 44100) = 1764, hold = round(0.030 * 44100) = 1323) are exact.
class AdsrWorkaroundEngineTests : public juce::UnitTest
{
public:
    AdsrWorkaroundEngineTests() : juce::UnitTest ("ADSR workaround engine", "AdsrWorkaroundEngine") {}

    static constexpr double sampleRate = 44100.0;
    static constexpr int delaySamples = 1764;
    static constexpr int holdSamples = 1323;

    void runTest() override
    {
        testPassthroughWhenGlobalFlagIsOff();
        testEngagingAddsNoSilence();
        testMessageIsAppliedDelaySamplesAfterItArrived();
        testMessageDelayedPastTheBlockIsAppliedInALaterBlock();
        testMessagesKeepTheirOrderAndSpacing();
        testSteadyStateBlockClocksWholeBlockWhenNoEvents();
        testNoteOnIsHardRestartedAsItArrivesThenPlayedAndReleased();
        testReleaseScheduledAcrossBlockBoundary();
        testNoteStillSoundingIsCutOffByTheHardRestart();
        testVoiceWithoutWorkaroundIsDelayedButNotRestarted();
        testNoteOnTooSoonAfterTheLastIsNotRestarted();
        testWorkaroundSwitchedOnJustAheadOfANoteStillRestartsIt();
        testWorkaroundSwitchedOffJustAheadOfANoteDoesNotRestartIt();
        testEachVoiceIsRestartedAheadOfItsOwnNotes();
        testDisengageAppliesWhatIsStillWaitingAtOnce();
        testDisengageFallsBackToPassthroughWithoutCrashing();
    }

private:
    std::vector<int16_t> sidOutputBuffer = std::vector<int16_t> (8192);

    struct Fixture
    {
        FakeSidChip sid;
        MidiInterpreter interpreter { sid };
        AdsrWorkaroundEngine engine;

        // NB: Channels are 1-based, as JUCE's are
        explicit Fixture (std::initializer_list<int> workaroundChannels = {}, bool global = true)
        {
            if (global)
                interpreter.process (juce::MidiMessage::controllerEvent (1, ContinuousController::AdsrWorkaroundGlobal, 127));

            for (int channel : workaroundChannels)
            {
                interpreter.process (juce::MidiMessage::controllerEvent (channel, ContinuousController::AdsrWorkaroundChannel, 127));

                // NB: Real attack/decay and sustain/release of 0xFF, unambiguously
                // distinct from both a hold's priming values (0x00/0xF0) and a
                // hard restart's (0x00/0x00)
                for (int controller : { ContinuousController::Attack, ContinuousController::Decay, ContinuousController::Sustain, ContinuousController::Release })
                    interpreter.process (juce::MidiMessage::controllerEvent (channel, controller, 127));
            }

            engine.prepare (sampleRate);
            sid.writeLog.clear();
            sid.timedWriteLog.clear();
        }
    };

    void process (Fixture& fixture, int numSamples, const juce::MidiBuffer& midi = {})
    {
        juce::AudioBuffer<float> buffer (2, numSamples);
        fixture.engine.processBlock (buffer, midi, fixture.sid, fixture.interpreter, sidOutputBuffer);
    }

    // NB: Writes to one voice's control, attack/decay and sustain/release
    // registers, as "sample:register=value" (register being 4, 5 or 6) joined
    // with spaces, from sample `from` up to but not including sample `to`.
    // A string so a mismatch reads as the whole sequence, not one element of it.
    static juce::String envelopeWrites (const FakeSidChip& sid, int from, int to, int channel = 0)
    {
        juce::StringArray writes;

        for (const auto& write : sid.timedWriteLog)
            if (write.sample >= from && write.sample < to && write.offset >= channel * 7 + 4 && write.offset <= channel * 7 + 6)
                writes.add (juce::String (write.sample) + ":" + juce::String (write.offset - channel * 7) + "=" + juce::String::toHexString (write.value));

        return writes.joinIntoString (" ");
    }

    // NB: The whole of what a hard restart at `sample` writes: gate off, then
    // attack/decay and sustain/release of zero. (The control register is
    // otherwise empty here - MidiInterpreter is given no power-on waveform.)
    static juce::String hardRestartAt (int sample)
    {
        const juce::String at (sample);

        return at + ":4=0 " + at + ":5=0 " + at + ":6=0";
    }

    // NB: What playing a note on a workaround voice writes at `sample`: a
    // clean gate edge with the envelope primed, then, holdSamples later, the
    // real attack/decay and sustain/release (see Fixture)
    static juce::String noteOnAt (int sample)
    {
        const juce::String at (sample);

        return at + ":4=0 " + at + ":5=0 " + at + ":6=f0 " + at + ":4=1";
    }

    static juce::String holdReleaseAt (int sample)
    {
        const juce::String at (sample);

        return at + ":5=ff " + at + ":6=ff";
    }

    static juce::String clocks (const FakeSidChip& sid)
    {
        juce::StringArray lengths;

        for (int length : sid.clockLog)
            lengths.add (juce::String (length));

        return lengths.joinIntoString (" ");
    }

    void testPassthroughWhenGlobalFlagIsOff()
    {
        beginTest ("with the global flag off, a block clocks the whole buffer in one go and a message is applied where it arrived");

        Fixture fixture ({}, false);

        juce::AudioBuffer<float> buffer (2, 512);
        juce::MidiBuffer midi;
        midi.addEvent (juce::MidiMessage::noteOn (1, 60, (juce::uint8) 127), 100);

        fixture.engine.processBlock (buffer, midi, fixture.sid, fixture.interpreter, sidOutputBuffer);

        expectEquals (clocks (fixture.sid), juce::String ("100 412"));
        expectEquals (envelopeWrites (fixture.sid, 0, 512), juce::String ("100:4=1"));
        expectWithinAbsoluteError (buffer.getSample (0, 0), 0.0f, 1.0e-6f);
        expectWithinAbsoluteError (buffer.getSample (0, 1), 1.0f / 32768.0f, 1.0e-6f);
    }

    void testEngagingAddsNoSilence()
    {
        beginTest ("the first block after enabling the global flag is clocked whole, with no silence added");

        Fixture fixture;

        juce::AudioBuffer<float> buffer (2, 4096);
        juce::MidiBuffer midi;

        fixture.engine.processBlock (buffer, midi, fixture.sid, fixture.interpreter, sidOutputBuffer);

        expectEquals (clocks (fixture.sid), juce::String ("4096"));
        expectWithinAbsoluteError (buffer.getSample (0, 0), 0.0f, 1.0e-6f); // first fake chip sample is value 0
        expectWithinAbsoluteError (buffer.getSample (0, 1), 1.0f / 32768.0f, 1.0e-6f);
        expectWithinAbsoluteError (buffer.getSample (1, 4095), 4095.0f / 32768.0f, 1.0e-6f);
    }

    void testMessageIsAppliedDelaySamplesAfterItArrived()
    {
        beginTest ("with the global flag on, a message is applied delaySamples after it arrived");

        Fixture fixture;

        juce::MidiBuffer midi;
        midi.addEvent (juce::MidiMessage::controllerEvent (1, ContinuousController::FilterCutoff, 100), 100);

        process (fixture, 4096, midi);

        expectEquals (clocks (fixture.sid), juce::String (100 + delaySamples) + " " + juce::String (4096 - 100 - delaySamples));
        expect (! fixture.sid.timedWriteLog.empty());

        for (const auto& write : fixture.sid.timedWriteLog)
            expectEquals (write.sample, 100 + delaySamples);
    }

    void testMessageDelayedPastTheBlockIsAppliedInALaterBlock()
    {
        beginTest ("a message whose delay runs past the end of its block is applied at the right sample of a later one");

        Fixture fixture;

        juce::MidiBuffer midi;
        midi.addEvent (juce::MidiMessage::controllerEvent (1, ContinuousController::FilterCutoff, 100), 3000);

        process (fixture, 4096, midi);
        expect (fixture.sid.timedWriteLog.empty());

        process (fixture, 512);
        expect (fixture.sid.timedWriteLog.empty());

        process (fixture, 512);

        // 3000 + 1764 = 4764, which is 156 samples into the third block
        expectEquals (clocks (fixture.sid), juce::String ("4096 512 156 356"));
        expect (! fixture.sid.timedWriteLog.empty());

        for (const auto& write : fixture.sid.timedWriteLog)
            expectEquals (write.sample, 3000 + delaySamples);
    }

    void testMessagesKeepTheirOrderAndSpacing()
    {
        beginTest ("messages are applied in the order, and with the spacing, they arrived in");

        Fixture fixture;

        juce::MidiBuffer midi;
        midi.addEvent (juce::MidiMessage::noteOn (1, 60, (juce::uint8) 127), 4000);
        midi.addEvent (juce::MidiMessage::noteOff (1, 60), 4010);
        midi.addEvent (juce::MidiMessage::noteOn (1, 62, (juce::uint8) 127), 4010);

        process (fixture, 4096, midi);
        process (fixture, 4096);

        expectEquals (envelopeWrites (fixture.sid, 0, 8192),
                      juce::String (4000 + delaySamples) + ":4=1 " + juce::String (4010 + delaySamples) + ":4=0 " + juce::String (4010 + delaySamples) + ":4=1");
    }

    void testSteadyStateBlockClocksWholeBlockWhenNoEvents()
    {
        beginTest ("a block with nothing to apply clocks the whole block in one segment");

        Fixture fixture;

        process (fixture, 4096);
        process (fixture, 512);

        expectEquals (clocks (fixture.sid), juce::String ("4096 512"));
    }

    void testNoteOnIsHardRestartedAsItArrivesThenPlayedAndReleased()
    {
        beginTest ("a note on for a workaround voice hard restarts it as it arrives, is played delaySamples later, and its hold released holdSamples after that");

        Fixture fixture ({ 1 });

        juce::MidiBuffer midi;
        midi.addEvent (juce::MidiMessage::noteOn (1, 60, (juce::uint8) 127), 500);

        process (fixture, 4096, midi);

        expectEquals (envelopeWrites (fixture.sid, 0, 4096),
                      hardRestartAt (500) + " " + noteOnAt (500 + delaySamples) + " " + holdReleaseAt (500 + delaySamples + holdSamples));
        expectEquals (clocks (fixture.sid), juce::String ("500 1764 1323 509"));
        expect (! fixture.interpreter.hasPendingAdsrRelease (0));
    }

    void testReleaseScheduledAcrossBlockBoundary()
    {
        beginTest ("a note whose delay and hold run past the end of its block is played and released at the right samples of later ones");

        Fixture fixture ({ 1 });

        juce::MidiBuffer midi;
        midi.addEvent (juce::MidiMessage::noteOn (1, 60, (juce::uint8) 127), 500);

        process (fixture, 1000, midi);
        expectEquals (envelopeWrites (fixture.sid, 0, 1000), hardRestartAt (500));
        expect (! fixture.interpreter.hasPendingAdsrRelease (0));

        process (fixture, 1000);
        expect (! fixture.interpreter.hasPendingAdsrRelease (0));

        process (fixture, 1000); // played at 2264
        expect (fixture.interpreter.hasPendingAdsrRelease (0));

        process (fixture, 1000); // released at 3587
        expect (! fixture.interpreter.hasPendingAdsrRelease (0));

        expectEquals (envelopeWrites (fixture.sid, 0, 4000),
                      hardRestartAt (500) + " " + noteOnAt (500 + delaySamples) + " " + holdReleaseAt (500 + delaySamples + holdSamples));
        expectEquals (clocks (fixture.sid), juce::String ("500 500 1000 264 736 587 413"));
    }

    void testNoteStillSoundingIsCutOffByTheHardRestart()
    {
        beginTest ("a note still sounding is cut off by the next note's hard restart, and its own note off then writes nothing");

        Fixture fixture ({ 1 });

        juce::MidiBuffer first;
        first.addEvent (juce::MidiMessage::noteOn (1, 60, (juce::uint8) 127), 0);
        process (fixture, 4096, first);

        // The first note ends on the very sample the second begins
        juce::MidiBuffer second;
        second.addEvent (juce::MidiMessage::noteOff (1, 60), 904); // 5000 overall
        second.addEvent (juce::MidiMessage::noteOn (1, 60, (juce::uint8) 127), 904);
        process (fixture, 4096, second);

        // At 5000 + delaySamples: nothing from the note off (the gate is
        // already off, and the real release rate mustn't replace the
        // restart's), then the note on
        expectEquals (envelopeWrites (fixture.sid, delaySamples + holdSamples + 1, 5000 + delaySamples + 1),
                      hardRestartAt (5000) + " " + noteOnAt (5000 + delaySamples));
    }

    void testVoiceWithoutWorkaroundIsDelayedButNotRestarted()
    {
        beginTest ("a voice without the workaround is delayed like every other, but not hard restarted");

        Fixture fixture ({ 2 });

        juce::MidiBuffer midi;
        midi.addEvent (juce::MidiMessage::noteOn (1, 60, (juce::uint8) 127), 500);

        process (fixture, 4096, midi);

        expectEquals (envelopeWrites (fixture.sid, 0, 4096), juce::String (500 + delaySamples) + ":4=1");
        expectEquals (clocks (fixture.sid), juce::String ("2264 1832"));
    }

    void testNoteOnTooSoonAfterTheLastIsNotRestarted()
    {
        beginTest ("a note on arriving before the last has been played gets no hard restart, which would only cut that one off as it started");

        Fixture fixture ({ 1 });

        juce::MidiBuffer midi;
        midi.addEvent (juce::MidiMessage::noteOn (1, 60, (juce::uint8) 127), 500);
        midi.addEvent (juce::MidiMessage::noteOn (1, 62, (juce::uint8) 127), 500 + delaySamples); // as the first is played
        process (fixture, 8192, midi);

        expectEquals (envelopeWrites (fixture.sid, 0, 8192),
                      hardRestartAt (500) + " " + noteOnAt (500 + delaySamples) + " " + holdReleaseAt (500 + delaySamples + holdSamples)
                          + " " + noteOnAt (500 + delaySamples * 2) + " " + holdReleaseAt (500 + delaySamples * 2 + holdSamples));
    }

    void testWorkaroundSwitchedOnJustAheadOfANoteStillRestartsIt()
    {
        beginTest ("a voice whose workaround is switched on just ahead of a note - not yet applied, as the note arrives - is still hard restarted");

        Fixture fixture;

        juce::MidiBuffer midi;
        midi.addEvent (juce::MidiMessage::controllerEvent (1, ContinuousController::AdsrWorkaroundChannel, 127), 499);
        midi.addEvent (juce::MidiMessage::noteOn (1, 60, (juce::uint8) 127), 500);
        process (fixture, 4096, midi);

        expect (envelopeWrites (fixture.sid, 0, 4096).startsWith (hardRestartAt (500) + " "));
    }

    void testWorkaroundSwitchedOffJustAheadOfANoteDoesNotRestartIt()
    {
        beginTest ("a voice whose workaround is switched off just ahead of a note - not yet applied, as the note arrives - isn't hard restarted");

        Fixture fixture ({ 1 });

        juce::MidiBuffer midi;
        midi.addEvent (juce::MidiMessage::controllerEvent (1, ContinuousController::AdsrWorkaroundChannel, 0), 499);
        midi.addEvent (juce::MidiMessage::noteOn (1, 60, (juce::uint8) 127), 500);
        process (fixture, 4096, midi);

        expectEquals (envelopeWrites (fixture.sid, 0, 4096), juce::String (500 + delaySamples) + ":4=1");
    }

    void testEachVoiceIsRestartedAheadOfItsOwnNotes()
    {
        beginTest ("each voice is hard restarted ahead of its own notes");

        Fixture fixture ({ 1, 2 });

        juce::MidiBuffer midi;
        midi.addEvent (juce::MidiMessage::noteOn (1, 60, (juce::uint8) 127), 500);
        midi.addEvent (juce::MidiMessage::noteOn (2, 60, (juce::uint8) 127), 700);
        process (fixture, 8192, midi);

        expectEquals (envelopeWrites (fixture.sid, 0, 8192, 0),
                      hardRestartAt (500) + " " + noteOnAt (500 + delaySamples) + " " + holdReleaseAt (500 + delaySamples + holdSamples));
        expectEquals (envelopeWrites (fixture.sid, 0, 8192, 1),
                      hardRestartAt (700) + " " + noteOnAt (700 + delaySamples) + " " + holdReleaseAt (700 + delaySamples + holdSamples));
        expectEquals (clocks (fixture.sid), juce::String ("500 200 1564 200 1123 200 4405"));
    }

    void testDisengageAppliesWhatIsStillWaitingAtOnce()
    {
        beginTest ("turning the global flag back off applies whatever is still waiting out its delay at the start of the next block, in order");

        Fixture fixture;

        juce::MidiBuffer midi;
        midi.addEvent (juce::MidiMessage::controllerEvent (1, ContinuousController::AdsrWorkaroundGlobal, 0), 100); // applied at 1864
        midi.addEvent (juce::MidiMessage::noteOn (1, 60, (juce::uint8) 127), 1500);                              // would be 3264
        midi.addEvent (juce::MidiMessage::noteOff (1, 60), 1600);                                                 // would be 3364
        process (fixture, 2048, midi);

        expect (! fixture.interpreter.isAdsrWorkaroundGlobalEnabled());
        expectEquals (envelopeWrites (fixture.sid, 0, 2048), juce::String());

        juce::MidiBuffer next;
        next.addEvent (juce::MidiMessage::noteOn (1, 64, (juce::uint8) 127), 10);
        process (fixture, 512, next);

        // No longer delayed: this block's own note on is applied where it arrived
        expectEquals (envelopeWrites (fixture.sid, 0, 4096), juce::String ("2048:4=1 2048:4=0 2058:4=1"));
        expectEquals (clocks (fixture.sid), juce::String ("1864 184 10 502"));
    }

    void testDisengageFallsBackToPassthroughWithoutCrashing()
    {
        beginTest ("turning the global flag back off falls back to plain passthrough clocking on the next block, without crashing");

        Fixture fixture ({ 1 });

        juce::MidiBuffer midi;
        midi.addEvent (juce::MidiMessage::noteOn (1, 60, (juce::uint8) 127), 3000); // hard restarted, but not yet played
        process (fixture, 4096, midi);

        fixture.interpreter.process (juce::MidiMessage::controllerEvent (1, ContinuousController::AdsrWorkaroundGlobal, 0));
        fixture.sid.clockLog.clear();

        process (fixture, 512);
        process (fixture, 4096);

        // Passthrough again - each block clocked in one go, the waiting note
        // having been played (without the workaround, its real envelope
        // values back in place of the restart's) at the start of the first
        expectEquals (clocks (fixture.sid), juce::String ("512 4096"));
        expectEquals (envelopeWrites (fixture.sid, 4096, 8704), juce::String ("4096:5=ff 4096:6=ff 4096:4=1"));
    }
};

static AdsrWorkaroundEngineTests adsrWorkaroundEngineTests;
