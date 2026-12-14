// C face of WebRTC's echo canceller (AEC3), for Vesper. Mono, float samples in [-1, 1],
// one 10 ms frame (rate / 100 samples) per call.
#ifndef VESPER_AEC_H
#define VESPER_AEC_H
#ifdef __cplusplus
extern "C" {
#endif
typedef struct VesperAEC VesperAEC;
VesperAEC *vesper_aec_create(int sample_rate, int noise_suppression);
/// Tuned: flags 1 = the echo path is linear and stable (no re-learning after quiet),
/// 2 = the delay is given (`delay_ms`) instead of searched for, 4 = no "dominant near-end"
/// switch (keeps suppressing when the echo is louder than expected).
VesperAEC *vesper_aec_create_tuned(int sample_rate, int noise_suppression, int flags, int delay_ms);
void vesper_aec_destroy(VesperAEC *aec);
/// What the speaker is about to play (the reference).
int vesper_aec_render(VesperAEC *aec, const float *frame);
/// The microphone, cleaned in place.
int vesper_aec_capture(VesperAEC *aec, float *frame);
/// The echo delay AEC3 found, in ms (-1 if unknown).
int vesper_aec_delay_ms(VesperAEC *aec);
#ifdef __cplusplus
}
#endif
#endif
