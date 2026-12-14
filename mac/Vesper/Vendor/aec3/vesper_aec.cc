#include "vesper_aec.h"
#include "modules/audio_processing/include/audio_processing.h"
#include "api/audio/echo_canceller3_config.h"
#include "modules/audio_processing/aec3/echo_canceller3.h"

namespace {
// AEC3 with our own settings (the library ships no factory for that).
class TunedFactory : public webrtc::EchoControlFactory {
 public:
  explicit TunedFactory(const webrtc::EchoCanceller3Config &config) : config_(config) {}
  std::unique_ptr<webrtc::EchoControl> Create(int rate, int render, int capture) override {
    return std::make_unique<webrtc::EchoCanceller3>(config_, std::nullopt, rate, render, capture);
  }
 private:
  webrtc::EchoCanceller3Config config_;
};
}  // namespace

struct VesperAEC {
  rtc::scoped_refptr<webrtc::AudioProcessing> apm;
  webrtc::StreamConfig config;
  int delay_ms = -1;
};

extern "C" VesperAEC *vesper_aec_create(int sample_rate, int noise_suppression) {
  return vesper_aec_create_tuned(sample_rate, noise_suppression, 0, 0);
}

extern "C" VesperAEC *vesper_aec_create_tuned(int sample_rate, int noise_suppression, int flags, int delay_ms) {
  webrtc::AudioProcessingBuilder builder;
  if (flags != 0) {
    webrtc::EchoCanceller3Config aec;
    if (flags & 1) aec.echo_removal_control.linear_and_stable_echo_path = true;
    if (flags & 2) aec.delay.use_external_delay_estimator = true;
    if (flags & 4) {
      aec.suppressor.dominant_nearend_detection.enr_threshold = 100.f;
      aec.suppressor.dominant_nearend_detection.use_during_initial_phase = false;
    }
    builder.SetEchoControlFactory(std::make_unique<TunedFactory>(aec));
  }
  auto apm = builder.Create();
  if (!apm) return nullptr;
  webrtc::AudioProcessing::Config c;
  c.echo_canceller.enabled = true;
  c.echo_canceller.mobile_mode = false;
  c.high_pass_filter.enabled = true;
  c.noise_suppression.enabled = noise_suppression != 0;
  c.noise_suppression.level = webrtc::AudioProcessing::Config::NoiseSuppression::kModerate;
  c.gain_controller1.enabled = false;
  c.gain_controller2.enabled = false;
  apm->ApplyConfig(c);
  return new VesperAEC{apm, webrtc::StreamConfig(sample_rate, 1), (flags & 2) ? delay_ms : -1};
}

extern "C" void vesper_aec_destroy(VesperAEC *aec) { delete aec; }

extern "C" int vesper_aec_render(VesperAEC *aec, const float *frame) {
  float copy[480];
  size_t n = aec->config.num_frames();
  if (n > 480) return -1;
  for (size_t i = 0; i < n; i++) copy[i] = frame[i];
  const float *src[1] = {frame};
  float *dst[1] = {copy};
  return aec->apm->ProcessReverseStream(src, aec->config, aec->config, dst);
}

extern "C" int vesper_aec_capture(VesperAEC *aec, float *frame) {
  if (aec->delay_ms >= 0) aec->apm->set_stream_delay_ms(aec->delay_ms);
  const float *src[1] = {frame};
  float *dst[1] = {frame};
  return aec->apm->ProcessStream(src, aec->config, aec->config, dst);
}

extern "C" int vesper_aec_delay_ms(VesperAEC *aec) {
  auto s = aec->apm->GetStatistics();
  return s.delay_ms ? *s.delay_ms : -1;
}
