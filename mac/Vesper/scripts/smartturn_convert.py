# Smart Turn v3.2 (full precision) → Core ML, with the Whisper log-mel front end inside, so Vesper
# passes 8 s of raw 16 kHz audio and gets the probability that the turn is finished.
# Needs: smart-turn-v3.2-gpu.onnx (huggingface.co/pipecat-ai/smart-turn-v3), Pipecat's
# pipecat/audio/turn/smart_turn/_whisper_features.py beside it as whisper_features.py, and Python
# 3.9-3.12 with torch, coremltools 8, onnx, onnx2torch, onnxruntime (coremltools on 3.14 lacks its
# native parts). Then compile: MLModel.compileModel(at:) → Resources/SmartTurn.mlmodelc.
import numpy as np, onnx, onnxruntime as ort, torch, torch.nn as nn, torch.nn.functional as F, coremltools as ct
from onnx2torch import convert
import whisper_features as wf

# Reshape nodes carry allowzero=1, which onnx2torch refuses; no shape here has a zero, so it is cleared.
m = onnx.load("smart-turn-v3.2-gpu.onnx")
for n in m.graph.node:
    if n.op_type == "Reshape":
        for a in n.attribute:
            if a.name == "allowzero":
                a.i = 0
onnx.save(m, "smart-turn-fp32-fixed.onnx")


class SmartTurn(nn.Module):
    """8 s of 16 kHz audio (float, -1...1, silence-padded at the start) -> probability the turn is finished."""

    def __init__(self, net):
        super().__init__()
        self.net = net
        n = np.arange(400)[:, None]
        k = np.arange(201)[None, :]
        win = wf._HANN_WINDOW[:, None]
        cos = (np.cos(2 * np.pi * n * k / 400) * win).T
        sin = (-np.sin(2 * np.pi * n * k / 400) * win).T
        self.register_buffer("dft", torch.tensor(np.concatenate([cos, sin])[:, None, :], dtype=torch.float32))
        self.register_buffer("mel", torch.tensor(wf._MEL_FILTERS.T, dtype=torch.float32))

    def forward(self, audio):  # (1, 128000)
        centered = audio - audio.mean()
        x = centered / torch.sqrt((centered ** 2).mean() + 1e-7)  # do_normalize
        x = F.pad(x[:, None, :], (200, 200), mode="reflect")  # centered STFT
        spec = F.conv1d(x, self.dft, stride=160)  # (1, 402, 801): windowed rFFT as a convolution
        power = spec[:, :201] ** 2 + spec[:, 201:] ** 2
        log = torch.log10(torch.clamp(torch.matmul(self.mel, power), min=1e-10))[:, :, :800]
        log = torch.maximum(log, log.max() - 8.0)
        return self.net((log + 4.0) / 4.0)  # already a sigmoid probability


model = SmartTurn(convert(onnx.load("smart-turn-fp32-fixed.onnx")).eval()).eval()
rng = np.random.default_rng(0)
example = (rng.standard_normal((1, 128000)) * 0.05).astype(np.float32)
ml = ct.convert(torch.jit.trace(model, torch.tensor(example)),
                inputs=[ct.TensorType(name="audio", shape=(1, 128000))],
                outputs=[ct.TensorType(name="finished")], minimum_deployment_target=ct.target.macOS15,
                compute_precision=ct.precision.FLOAT32)
ml.save("SmartTurn.mlpackage")
reference = ort.InferenceSession("smart-turn-v3.2-gpu.onnx")
for _ in range(3):
    x = (rng.standard_normal(128000) * 0.05).astype(np.float32)
    want = reference.run(None, {"input_features": wf.compute_whisper_log_mel_features(x)[None]})[0][0, 0]
    got = float(np.array(ml.predict({"audio": x[None]})["finished"]).reshape(-1)[0])
    print(f"official {want:.4f}  coreml {got:.4f}")
