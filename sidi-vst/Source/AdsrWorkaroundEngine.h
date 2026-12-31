#pragma once

#include "ISidChip.h"
#include "MidiInterpreter.h"
#include <juce_audio_basics/juce_audio_basics.h>
#include <array>
#include <deque>
#include <vector>

/**
    Owns the sample-accurate event-scheduling plumbing behind the "ADSR
    workaround" (see ContinuousController::AdsrWorkaroundGlobal/AdsrWorkaroundChannel,
    and MidiInterpreter's beginHardRestart and ADSR priming/hold). Kept
    separate from the AudioProcessor so the block logic can be driven by a
    FakeSidChip in tests instead of the real reSIDfp::SID.

    While MidiInterpreter's global flag is off, processBlock() behaves exactly
    like a plain clock-and-copy loop: every message is applied where it arrived.

    While it's on, every message - whichever voice it's for, and whether or not
    that voice has the workaround on - is applied delaySamples() (40ms) after
    it arrived. A voice has to be hard restarted that long before a note is
    played on it (see MidiInterpreter::beginHardRestart for what that is and
    why), and a plugin can't see a note coming: the only way to act ahead of a
    note is to hold the note back. So a note on for a voice with the
    workaround on hard restarts that voice the moment it arrives, and is then
    played, with everything else that arrived around it, 40ms later. Delaying
    everything alike keeps the voices in time with each other, and makes the
    delay one constant figure for the whole plugin.

    That delay is real and audible, and this class deliberately does not
    report it to the host as latency: the documented contract is that the user
    is told about it, and compensates in their DAW (eg. a -40ms track delay)
    if they want to. The audio itself is never delayed or interrupted - the
    chip is clocked straight through every block, including the one in which
    the flag turns on.

    Turning the global flag off again applies whatever is still waiting out
    its delay at the start of the next block, all at once and in order, and
    goes back to passthrough. That bunches up to 40ms of messages together -
    deliberately glitchy per the documented "don't touch this during
    playback" contract, but nothing is lost, so no note is left hanging.
*/
class AdsrWorkaroundEngine
{
public:
    // NB: holdDurationMs matches the MIDIbox SID manual's documented ADSR-bug
    // workaround duration. hardRestartMs is how far ahead of a note its voice
    // is hard restarted, and so how long everything is delayed by: the
    // envelope's rate counter can take 33.3ms (32768 cycles at the PAL clock)
    // to come round to the restart's fast release, which then takes up to
    // another 6ms to run the envelope down to nothing. Matches sidi-web's
    // Processor.hardRestartMs.
    static constexpr double holdDurationMs = 30.0;
    static constexpr double hardRestartMs = 40.0;

    void prepare (double sampleRate);

    void processBlock (juce::AudioBuffer<float>& buffer,
                        const juce::MidiBuffer& midiMessages,
                        ISidChip& sid,
                        MidiInterpreter& interpreter,
                        std::vector<int16_t>& sidOutputBuffer);

private:
    // NB: In the order they're dealt with when several fall on one sample. A
    // hard restart goes first so it gets in ahead of the previous note's note
    // off when that's played on the very sample the restart is due; a hold's
    // release goes last, as it always has.
    enum class EventKind
    {
        hardRestart,
        message,
        holdRelease,
    };

    struct ScheduledEvent
    {
        int position; // sample offset from the start of this block
        EventKind kind;
        juce::MidiMessage message; // only for EventKind::message
        int channel;               // only for the other two
    };

    struct DelayedMessage
    {
        juce::int64 playAtSample;
        juce::MidiMessage message;
    };

    void noteArrival (const juce::MidiMessage& message, juce::int64 arrivedAtSample, int position, std::vector<ScheduledEvent>& events);

    // NB: Has the interpreter write whatever it deferred (see MidiInterpreter::flush) first
    void clockAndWrite (ISidChip& sid, MidiInterpreter& interpreter, std::vector<int16_t>& sidOutputBuffer,
                         juce::AudioBuffer<float>& buffer, int outputStart, int numSamplesToClock);

    // NB: Clocks/processes a sorted event list across this block, writing chip
    // audio into buffer. A note on that arms a new hold may need to insert its
    // own release event mid-loop if that release falls inside this same block
    // - see the .cpp for why a single pre-sort isn't enough.
    void runEventLoop (juce::AudioBuffer<float>& buffer, ISidChip& sid, MidiInterpreter& interpreter,
                        std::vector<int16_t>& sidOutputBuffer, std::vector<ScheduledEvent> events,
                        juce::int64 blockStartSample, int numSamples);

    int holdSamples = 0;
    int delaySamples = 0;
    bool engaged = false;

    // NB: Every sample ever clocked. Block positions are offsets from it.
    juce::int64 sampleCounter = 0;

    // NB: Messages still waiting out their delay, in the order they arrived
    // (and so the order they're to be played in).
    std::deque<DelayedMessage> delayedMessages;

    std::array<juce::int64, 3> releaseAtSample { -1, -1, -1 };

    // NB: The workaround flags and each voice's last note on, as of the
    // messages that have *arrived* - which while engaged is 40ms of messages
    // ahead of what MidiInterpreter, which only hears of them as they're
    // played, can say. A hard restart is decided on as a note arrives, so
    // this is what has to decide it. lastNoteOnPlayAtSample is -1 for none.
    bool arrivedGlobalEnabled = false;
    std::array<bool, 3> arrivedChannelEnabled { false, false, false };
    std::array<juce::int64, 3> lastNoteOnPlayAtSample { -1, -1, -1 };
};
