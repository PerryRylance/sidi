# Standalone build for the MIDI interpretation test suite.
#
# This is deliberately independent of the Projucer/VS2026 plugin build -
# these tests need only juce_core and juce_audio_basics (no audio device,
# no VST3 SDK), so a plain Makefile keeps the loop fast on any Linux/WSL
# box with JUCE cloned locally. Override JUCE_DIR if your checkout lives
# elsewhere.
#
#   make JUCE_DIR=/path/to/JUCE test

JUCE_DIR ?= $(HOME)/JUCE
JUCE_MODULES := $(JUCE_DIR)/modules

# NB: The real chip, for the tests that measure what it does rather than
# what was written to it (see AdsrWorkaroundRetriggerTests.cpp). A git
# submodule at the repo root - run `node scripts/setup-libresidfp.js` there
# first, to generate its config headers.
RESIDFP_DIR ?= ../../libresidfp-main/src

CXX ?= g++
CXXFLAGS := -std=c++17 -Wall -Wextra \
            -I$(JUCE_MODULES) -I. -I$(RESIDFP_DIR) -I$(RESIDFP_DIR)/resample \
            -DJUCE_GLOBAL_MODULE_SETTINGS_INCLUDED=1 \
            -DJUCE_STANDALONE_APPLICATION=1 \
            -DJUCE_USE_CURL=0

LDLIBS := -lpthread -ldl -lrt

BUILD_DIR := build

TEST_SOURCES := \
    NotePitchInterpretationTests.cpp \
    PulseWidthInterpretationTests.cpp \
    WaveformInterpretationTests.cpp \
    ControlBitsInterpretationTests.cpp \
    AdsrEnvelopeInterpretationTests.cpp \
    NoteControlInterpretationTests.cpp \
    FilterInterpretationTests.cpp \
    VolumeInterpretationTests.cpp \
    PitchBendAndRpnRangeInterpretationTests.cpp \
    AdsrWorkaroundInterpretationTests.cpp \
    ResetInterpretationTests.cpp \
    FrequencyInterpretationTests.cpp \
    AdsrWorkaroundEngineTests.cpp \
    AdsrWorkaroundRetriggerTests.cpp

RESIDFP_SOURCES := \
    Dac.cpp EnvelopeGenerator.cpp ExternalFilter.cpp Filter.cpp Filter6581.cpp Filter8580.cpp \
    FilterModelConfig.cpp FilterModelConfig6581.cpp FilterModelConfig8580.cpp Integrator6581.cpp \
    Integrator8580.cpp OpAmp.cpp SID.cpp Spline.cpp WaveformCalculator.cpp WaveformGenerator.cpp \
    resample/SincResampler.cpp

RESIDFP_OBJECTS := $(patsubst %.cpp,$(BUILD_DIR)/residfp/%.o,$(RESIDFP_SOURCES))

OBJECTS := \
    $(BUILD_DIR)/JuceCoreModule.o \
    $(BUILD_DIR)/juce_core_CompilationTime.o \
    $(BUILD_DIR)/JuceAudioBasicsModule.o \
    $(BUILD_DIR)/MidiInterpreter.o \
    $(BUILD_DIR)/AdsrWorkaroundEngine.o \
    $(BUILD_DIR)/SidChipAdapter.o \
    $(RESIDFP_OBJECTS) \
    $(BUILD_DIR)/Main.o \
    $(patsubst %.cpp,$(BUILD_DIR)/%.o,$(TEST_SOURCES))

TARGET := $(BUILD_DIR)/sidi-vst-tests

.PHONY: all test clean

all: $(TARGET)

$(BUILD_DIR):
	mkdir -p $(BUILD_DIR)

$(BUILD_DIR)/%.o: %.cpp | $(BUILD_DIR)
	$(CXX) $(CXXFLAGS) -c $< -o $@

$(BUILD_DIR)/JuceCoreModule.o: Support/JuceCoreModule.cpp | $(BUILD_DIR)
	$(CXX) $(CXXFLAGS) -c $< -o $@

$(BUILD_DIR)/JuceAudioBasicsModule.o: Support/JuceAudioBasicsModule.cpp | $(BUILD_DIR)
	$(CXX) $(CXXFLAGS) -c $< -o $@

$(BUILD_DIR)/MidiInterpreter.o: ../Source/MidiInterpreter.cpp | $(BUILD_DIR)
	$(CXX) $(CXXFLAGS) -c $< -o $@

$(BUILD_DIR)/AdsrWorkaroundEngine.o: ../Source/AdsrWorkaroundEngine.cpp | $(BUILD_DIR)
	$(CXX) $(CXXFLAGS) -c $< -o $@

$(BUILD_DIR)/SidChipAdapter.o: ../Source/SidChipAdapter.cpp | $(BUILD_DIR)
	$(CXX) $(CXXFLAGS) -c $< -o $@

# NB: Optimised, and without this project's warnings - it's somebody else's
# code, and the tests clock a few seconds of audio through it.
$(BUILD_DIR)/residfp/%.o: $(RESIDFP_DIR)/%.cpp | $(BUILD_DIR)
	mkdir -p $(dir $@)
	$(CXX) -std=c++17 -O2 -I$(RESIDFP_DIR) -I$(RESIDFP_DIR)/resample -c $< -o $@

$(BUILD_DIR)/juce_core_CompilationTime.o: $(JUCE_MODULES)/juce_core/juce_core_CompilationTime.cpp | $(BUILD_DIR)
	$(CXX) $(CXXFLAGS) -c $< -o $@

$(TARGET): $(OBJECTS)
	$(CXX) $(OBJECTS) -o $@ $(LDLIBS)

test: $(TARGET)
	./$(TARGET)

clean:
	rm -rf $(BUILD_DIR)
