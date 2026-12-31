#include "Support/FakeSidChip.h"
#include "../Source/AdsrWorkaroundEngine.h"
#include "../Source/ContinuousController.h"
#include "../Source/MidiInterpreter.h"
#include <juce_audio_basics/juce_audio_basics.h>
#include <juce_core/juce_core.h>
#include <array>
#include <initializer_list>
#include <vector>

// Covers direct 16-bit frequency control: three CCs carrying bits 0-6, 7-13 and 14-15 of the
// oscillator's frequency register, committed to the chip as one lo/hi pair by flush(). Mirrors
// sidi-web/tests/frequency.test.ts - the two must interpret these identically. The grammar's
// factory has no counterpart here, so its round trips aren't ported.
namespace
{
    juce::MidiMessage cc (int channel, int controller, int value)
    {
        return juce::MidiMessage::controllerEvent (channel + 1, controller, value);
    }

    juce::MidiMessage noteOn (int channel, int key)
    {
        return juce::MidiMessage::noteOn (channel + 1, key, (juce::uint8) 127);
    }

    // NB: Max position, interpreted as an amount of +1.0
    juce::MidiMessage pitchWheelUp (int channel)
    {
        return juce::MidiMessage::pitchWheel (channel + 1, 16383);
    }

    std::array<juce::MidiMessage, 3> frequencyMessages (int channel, int registerValue)
    {
        return {
            cc (channel, ContinuousController::FrequencyLow, registerValue & 0x7F),
            cc (channel, ContinuousController::FrequencyMid, (registerValue >> 7) & 0x7F),
            cc (channel, ContinuousController::FrequencyHigh, (registerValue >> 14) & 0x03),
        };
    }

    int readFrequency (const FakeSidChip& sid, int channel)
    {
        const size_t address = (size_t) channel * 7;
        return sid.registers[address] | (sid.registers[address + 1] << 8);
    }

    // NB: Writes to one voice's frequency registers as "sample:register=value" joined with spaces.
    // A string so a mismatch reads as the whole sequence, not one element of it.
    juce::String frequencyWrites (const FakeSidChip& sid, int channel)
    {
        const int address = channel * 7;
        juce::StringArray writes;

        for (auto& w : sid.timedWriteLog)
            if (w.offset == address || w.offset == address + 1)
                writes.add (juce::String (w.sample) + ":" + juce::String (w.offset - address) + "=" + juce::String::toHexString ((int) w.value));

        return writes.joinIntoString (" ");
    }
}

class FrequencyInterpretationTests : public juce::UnitTest
{
public:
    FrequencyInterpretationTests() : juce::UnitTest ("Frequency interpretation", "MidiInterpreter") {}

    void runTest() override
    {
        testControllerNumbers();
        testIgnoredOnChannelWithNoOscillator();

        for (int channel = 0; channel < 3; ++channel)
        {
            testEveryBitReachesTheChip (channel);
            testNothingIsWrittenUntilFlush (channel);
            testControllersCanArriveInAnyOrder (channel);
            testOnlyTwoLowestBitsOfHighControllerAreUsed (channel);
            testControllerNotSentKeepsItsBits (channel);
            testFrequencyWinsOverNoteOnInSameTick (channel);
            testFrequencyWinsOverPitchWheelInSameTick (channel);
            testLaterNoteOnOverrides (channel);
            testLaterPitchWheelOverrides (channel);
            testControllerAloneReplacesItsBitsOfTheNotesFrequency (channel);
            testControllerAloneInSameTickAsNote (channel);
            testReachesNoOtherOscillator (channel);
            testResetInSameTickDoesNotDropFrequency (channel);
            testLaterResetLeavesFrequencyAlone (channel);
        }
    }

private:
    static void sendFrequency (MidiInterpreter& interpreter, int channel, int registerValue)
    {
        for (auto& message : frequencyMessages (channel, registerValue))
            interpreter.process (message);
    }

    void testControllerNumbers()
    {
        beginTest ("the frequency controllers are 20, 21 and 22");

        expectEquals (ContinuousController::FrequencyLow, 20);
        expectEquals (ContinuousController::FrequencyMid, 21);
        expectEquals (ContinuousController::FrequencyHigh, 22);
    }

    void testIgnoredOnChannelWithNoOscillator()
    {
        beginTest ("frequency controllers on a channel with no oscillator are ignored");

        FakeSidChip sid;
        MidiInterpreter interpreter (sid);

        sendFrequency (interpreter, 3, 0xABCD);
        interpreter.flush();

        expectEquals ((int) sid.writeLog.size(), 0);
    }

    void testEveryBitReachesTheChip (int channel)
    {
        beginTest ("register values reach the chip bit for bit, channel " + juce::String (channel));

        for (int registerValue : { 0x0000, 0x0001, 0x007F, 0x0080, 0x00FF, 0x0100, 0x3FFF, 0x4000, 0x8080, 0x1234, 0xABCD, 0xFFFE, 0xFFFF })
        {
            FakeSidChip sid;
            MidiInterpreter interpreter (sid);

            sendFrequency (interpreter, channel, registerValue);
            interpreter.flush();

            const size_t address = (size_t) channel * 7;
            expectEquals ((int) sid.registers[address], registerValue & 0xFF, "lo byte of " + juce::String (registerValue));
            expectEquals ((int) sid.registers[address + 1], registerValue >> 8, "hi byte of " + juce::String (registerValue));
        }
    }

    void testNothingIsWrittenUntilFlush (int channel)
    {
        beginTest ("nothing is written until flush, which then writes the low and high bytes once each, channel " + juce::String (channel));

        FakeSidChip sid;
        MidiInterpreter interpreter (sid);

        sendFrequency (interpreter, channel, 0xABCD);
        expectEquals (frequencyWrites (sid, channel), juce::String());

        interpreter.flush();
        expectEquals (frequencyWrites (sid, channel), juce::String ("0:0=cd 0:1=ab"));

        interpreter.flush();
        expectEquals (frequencyWrites (sid, channel), juce::String ("0:0=cd 0:1=ab"));
    }

    void testControllersCanArriveInAnyOrder (int channel)
    {
        beginTest ("the three controllers can arrive in any order, channel " + juce::String (channel));

        const int orders[6][3] = { { 0, 1, 2 }, { 0, 2, 1 }, { 1, 0, 2 }, { 1, 2, 0 }, { 2, 0, 1 }, { 2, 1, 0 } };

        for (auto& order : orders)
        {
            FakeSidChip sid;
            MidiInterpreter interpreter (sid);
            const auto messages = frequencyMessages (channel, 0xABCD);

            for (int index : order)
                interpreter.process (messages[(size_t) index]);

            interpreter.flush();

            expectEquals (readFrequency (sid, channel), 0xABCD);
        }
    }

    void testOnlyTwoLowestBitsOfHighControllerAreUsed (int channel)
    {
        beginTest ("only the two lowest bits of the high controller are used, channel " + juce::String (channel));

        FakeSidChip sid;
        MidiInterpreter interpreter (sid);

        interpreter.process (cc (channel, ContinuousController::FrequencyHigh, 0x7E));
        interpreter.flush();

        expectEquals (readFrequency (sid, channel), 0x8000);
    }

    void testControllerNotSentKeepsItsBits (int channel)
    {
        beginTest ("a controller that is not sent keeps the bits it had, channel " + juce::String (channel));

        FakeSidChip sid;
        MidiInterpreter interpreter (sid);

        sendFrequency (interpreter, channel, 0xABCD);
        interpreter.flush();

        interpreter.process (cc (channel, ContinuousController::FrequencyLow, 0x00));
        interpreter.flush();

        expectEquals (readFrequency (sid, channel), 0xAB80);
    }

    void testFrequencyWinsOverNoteOnInSameTick (int channel)
    {
        beginTest ("a frequency wins over a note on in the same tick, whichever comes first, channel " + juce::String (channel));

        for (bool frequencyFirst : { true, false })
        {
            FakeSidChip sid;
            MidiInterpreter interpreter (sid);

            if (frequencyFirst)
                sendFrequency (interpreter, channel, 0xABCD);

            interpreter.process (noteOn (channel, 60));

            if (! frequencyFirst)
                sendFrequency (interpreter, channel, 0xABCD);

            interpreter.flush();

            expectEquals (readFrequency (sid, channel), 0xABCD);
        }
    }

    void testFrequencyWinsOverPitchWheelInSameTick (int channel)
    {
        beginTest ("a frequency wins over a pitch wheel in the same tick, whichever comes first, channel " + juce::String (channel));

        for (bool wheelFirst : { true, false })
        {
            FakeSidChip sid;
            MidiInterpreter interpreter (sid);

            interpreter.process (noteOn (channel, 60));
            interpreter.flush();

            if (wheelFirst)
                interpreter.process (pitchWheelUp (channel));

            sendFrequency (interpreter, channel, 0xABCD);

            if (! wheelFirst)
                interpreter.process (pitchWheelUp (channel));

            interpreter.flush();

            expectEquals (readFrequency (sid, channel), 0xABCD);
        }
    }

    void testLaterNoteOnOverrides (int channel)
    {
        beginTest ("a note on in a later tick overrides the frequency, channel " + juce::String (channel));

        FakeSidChip sid;
        MidiInterpreter interpreter (sid);

        sendFrequency (interpreter, channel, 0xABCD);
        interpreter.flush();

        interpreter.process (noteOn (channel, 60));
        interpreter.flush();

        expectEquals (readFrequency (sid, channel), 0x1167);
    }

    void testLaterPitchWheelOverrides (int channel)
    {
        beginTest ("a pitch wheel in a later tick overrides the frequency, channel " + juce::String (channel));

        FakeSidChip sid;
        MidiInterpreter interpreter (sid);

        interpreter.process (noteOn (channel, 60));
        sendFrequency (interpreter, channel, 0xABCD);
        interpreter.flush();

        interpreter.process (pitchWheelUp (channel));
        interpreter.flush();

        // NB: C4 bent up the default 2 semitones, as PitchBendAndRpnRangeInterpretationTests has it
        expectEquals (readFrequency (sid, channel), 0x1389);
    }

    void testControllerAloneReplacesItsBitsOfTheNotesFrequency (int channel)
    {
        beginTest ("a controller sent alone after a note replaces its own bits of the note's frequency, channel " + juce::String (channel));

        FakeSidChip sid;
        MidiInterpreter interpreter (sid);

        interpreter.process (noteOn (channel, 60));
        interpreter.flush();

        interpreter.process (cc (channel, ContinuousController::FrequencyLow, 0x00));
        interpreter.flush();

        expectEquals (readFrequency (sid, channel), 0x1100);
    }

    void testControllerAloneInSameTickAsNote (int channel)
    {
        beginTest ("a controller sent alone in the same tick as a note does the same, whichever comes first, channel " + juce::String (channel));

        for (bool controllerFirst : { true, false })
        {
            FakeSidChip sid;
            MidiInterpreter interpreter (sid);

            if (controllerFirst)
                interpreter.process (cc (channel, ContinuousController::FrequencyLow, 0x00));

            interpreter.process (noteOn (channel, 60));

            if (! controllerFirst)
                interpreter.process (cc (channel, ContinuousController::FrequencyLow, 0x00));

            interpreter.flush();

            expectEquals (readFrequency (sid, channel), 0x1100);
        }
    }

    void testReachesNoOtherOscillator (int channel)
    {
        beginTest ("a frequency reaches no other oscillator, channel " + juce::String (channel));

        FakeSidChip sid;
        MidiInterpreter interpreter (sid);

        sendFrequency (interpreter, channel, 0xABCD);
        interpreter.flush();

        for (int other = 0; other < 3; ++other)
            if (other != channel)
                expectEquals (frequencyWrites (sid, other), juce::String());
    }

    void testResetInSameTickDoesNotDropFrequency (int channel)
    {
        beginTest ("a reset in the same tick does not drop the frequency, whichever comes first, channel " + juce::String (channel));

        for (bool resetFirst : { true, false })
        {
            FakeSidChip sid;
            MidiInterpreter interpreter (sid);

            if (resetFirst)
                interpreter.process (cc (channel, ContinuousController::Reset, 0));

            sendFrequency (interpreter, channel, 0xABCD);

            if (! resetFirst)
                interpreter.process (cc (channel, ContinuousController::Reset, 0));

            interpreter.flush();

            expectEquals (readFrequency (sid, channel), 0xABCD);
        }
    }

    void testLaterResetLeavesFrequencyAlone (int channel)
    {
        beginTest ("a reset in a later tick leaves the frequency of an oscillator with no note alone, channel " + juce::String (channel));

        FakeSidChip sid;
        MidiInterpreter interpreter (sid);

        sendFrequency (interpreter, channel, 0xABCD);
        interpreter.flush();

        interpreter.process (cc (channel, ContinuousController::Reset, 0));
        interpreter.flush();

        expectEquals (readFrequency (sid, channel), 0xABCD);
    }
};

static FrequencyInterpretationTests frequencyInterpretationTests;

// Covers when, in the output, a direct frequency reaches the chip once the block-processing layer
// is in charge of calling flush(). Mirrors sidi-web/tests/frequencyScheduling.test.ts, plus what
// only a plugin has to cope with: a host that hands over the controllers of one sample grouped by
// controller number (see ContinuousController.h), and the ADSR workaround's delay.
class FrequencyEngineTests : public juce::UnitTest
{
public:
    FrequencyEngineTests() : juce::UnitTest ("Frequency scheduling", "AdsrWorkaroundEngine") {}

    void runTest() override
    {
        testLandsAsOnePairOnItsSample();
        testNoteOnInSameSampleIsNeverHeard();
        testHoldsUntilALaterNoteOn();
        testSweepLandsEachOnItsOwnSample();
        testSweepGroupedByControllerWithinABlock();
        testFrequencyOnLastSampleOfBlockIsNotLost();
        testDelayedWithEverythingElseWhileWorkaroundIsOn();
    }

private:
    static constexpr double sampleRate = 44100.0;
    static constexpr int delaySamples = 1764; // NB: 40ms, see AdsrWorkaroundEngine::hardRestartMs
    static constexpr int holdSamples = 1323;  // NB: 30ms, see AdsrWorkaroundEngine::holdDurationMs

    struct Fixture
    {
        FakeSidChip sid;
        MidiInterpreter interpreter { sid };
        AdsrWorkaroundEngine engine;
        std::vector<int16_t> sidOutputBuffer = std::vector<int16_t> (8192);

        Fixture() { engine.prepare (sampleRate); }

        void process (int numSamples, const juce::MidiBuffer& midi = {})
        {
            juce::AudioBuffer<float> buffer (2, numSamples);
            engine.processBlock (buffer, midi, sid, interpreter, sidOutputBuffer);
        }
    };

    static void addFrequency (juce::MidiBuffer& midi, int position, int channel, int registerValue)
    {
        for (auto& message : frequencyMessages (channel, registerValue))
            midi.addEvent (message, position);
    }

    void testLandsAsOnePairOnItsSample()
    {
        beginTest ("a frequency lands as one pair of writes on the sample it arrived at");

        Fixture fixture;
        juce::MidiBuffer midi;
        addFrequency (midi, 100, 0, 0xABCD);

        fixture.process (500, midi);

        expectEquals (frequencyWrites (fixture.sid, 0), juce::String ("100:0=cd 100:1=ab"));
    }

    void testNoteOnInSameSampleIsNeverHeard()
    {
        beginTest ("a frequency on the same sample as a note on is the frequency that note is heard at, whichever comes first");

        for (bool frequencyFirst : { true, false })
        {
            Fixture fixture;
            juce::MidiBuffer midi;

            if (frequencyFirst)
                addFrequency (midi, 100, 0, 0xABCD);

            midi.addEvent (noteOn (0, 60), 100);

            if (! frequencyFirst)
                addFrequency (midi, 100, 0, 0xABCD);

            fixture.process (500, midi);

            // NB: Nothing was clocked between whatever was written on sample 100, so what the
            // registers hold after it is all that was ever heard
            for (auto& w : fixture.sid.timedWriteLog)
                if (w.offset == 0 || w.offset == 1)
                    expectEquals (w.sample, 100);

            expectEquals (readFrequency (fixture.sid, 0), 0xABCD);
        }
    }

    void testHoldsUntilALaterNoteOn()
    {
        beginTest ("a frequency holds until a later note on");

        Fixture fixture;
        juce::MidiBuffer midi;
        addFrequency (midi, 100, 0, 0xABCD);
        midi.addEvent (noteOn (0, 60), 300);

        fixture.process (500, midi);

        expectEquals (frequencyWrites (fixture.sid, 0), juce::String ("100:0=cd 100:1=ab 300:0=67 300:1=11"));
    }

    void testSweepLandsEachOnItsOwnSample()
    {
        beginTest ("a sweep of frequencies lands each on its own sample");

        Fixture fixture;
        juce::MidiBuffer midi;
        addFrequency (midi, 100, 0, 0x1000);
        addFrequency (midi, 110, 0, 0x0FF0);
        addFrequency (midi, 120, 0, 0x0FE0);

        fixture.process (500, midi);

        expectEquals (frequencyWrites (fixture.sid, 0), juce::String ("100:0=0 100:1=10 110:0=f0 110:1=f 120:0=e0 120:1=f"));
    }

    // NB: What JUCE's VST3 wrapper hands over: every point of one controller, then every point of
    // the next. juce::MidiBuffer keeps events sorted by sample, so each sample still gets its own
    // three - only the order within a sample, and against a note on there, is lost.
    void testSweepGroupedByControllerWithinABlock()
    {
        beginTest ("a sweep and its note on handed over grouped by controller, as a VST3 host does, sounds the same");

        Fixture fixture;
        juce::MidiBuffer midi;
        const int positions[3] = { 100, 110, 120 };
        const int values[3] = { 0x1000, 0x8FF0, 0x4FE1 };

        for (int controller = 2; controller >= 0; --controller)
            for (int step = 0; step < 3; ++step)
                midi.addEvent (frequencyMessages (0, values[step])[(size_t) controller], positions[step]);

        midi.addEvent (noteOn (0, 60), 100);

        fixture.process (500, midi);

        expectEquals (frequencyWrites (fixture.sid, 0), juce::String ("100:0=0 100:1=10 110:0=f0 110:1=8f 120:0=e1 120:1=4f"));
    }

    void testFrequencyOnLastSampleOfBlockIsNotLost()
    {
        beginTest ("a frequency arriving on the last sample of a block is written on that sample, not the next block's first");

        Fixture fixture;
        juce::MidiBuffer midi;
        addFrequency (midi, 499, 0, 0xABCD);

        fixture.process (500, midi);
        fixture.process (500);

        expectEquals (frequencyWrites (fixture.sid, 0), juce::String ("499:0=cd 499:1=ab"));
    }

    void testDelayedWithEverythingElseWhileWorkaroundIsOn()
    {
        beginTest ("with the ADSR workaround on, a frequency is delayed with its note on, which is still restarted, primed and released");

        Fixture fixture;

        juce::MidiBuffer setup;
        setup.addEvent (cc (0, ContinuousController::AdsrWorkaroundGlobal, 127), 0);
        setup.addEvent (cc (0, ContinuousController::AdsrWorkaroundChannel, 127), 0);

        for (int controller : { ContinuousController::Attack, ContinuousController::Decay, ContinuousController::Sustain, ContinuousController::Release })
            setup.addEvent (cc (0, controller, 127), 0);

        fixture.process (4000, setup);
        fixture.sid.timedWriteLog.clear();

        juce::MidiBuffer midi;
        midi.addEvent (noteOn (0, 60), 100);
        addFrequency (midi, 100, 0, 0xABCD);

        fixture.process (4000, midi);

        const int arrived = 4000 + 100;
        const int played = arrived + delaySamples;

        for (auto& w : fixture.sid.timedWriteLog)
            if (w.offset == 0 || w.offset == 1)
                expectEquals (w.sample, played);

        expectEquals (readFrequency (fixture.sid, 0), 0xABCD);

        juce::StringArray envelopeWrites;

        for (auto& w : fixture.sid.timedWriteLog)
            if (w.offset >= 4 && w.offset <= 6)
                envelopeWrites.add (juce::String (w.sample - arrived) + ":" + juce::String (w.offset) + "=" + juce::String::toHexString ((int) w.value));

        const juce::String expected =
            "0:4=0 0:5=0 0:6=0 "
            + juce::String (delaySamples) + ":4=0 " + juce::String (delaySamples) + ":5=0 " + juce::String (delaySamples) + ":6=f0 "
            + juce::String (delaySamples) + ":4=1 "
            + juce::String (delaySamples + holdSamples) + ":5=ff " + juce::String (delaySamples + holdSamples) + ":6=ff";

        expectEquals (envelopeWrites.joinIntoString (" "), expected);
    }
};

static FrequencyEngineTests frequencyEngineTests;
