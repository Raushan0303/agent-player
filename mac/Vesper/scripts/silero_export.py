"""Writes Resources/silero_vad.bin: the 16 kHz weights of Silero VAD v5 for Voice/Silero.swift.

Silero VAD (https://github.com/snakers4/silero-vad) is MIT licensed; the ONNX file is the
copy Pipecat ships. Needs the `onnx` and `numpy` packages:

    python scripts/silero_export.py path/to/silero_vad.onnx Resources/silero_vad.bin
"""
import sys

import numpy as np
import onnx
from onnx import numpy_helper

ORDER = (["stft.forward_basis_buffer"]
         + [f"encoder.{i}.reparam_conv.{part}" for i in range(4) for part in ("weight", "bias")]
         + ["decoder.rnn.weight_ih", "decoder.rnn.weight_hh", "decoder.rnn.bias_ih", "decoder.rnn.bias_hh",
            "decoder.decoder.2.weight", "decoder.decoder.2.bias"])
PREFIX = "If_0_then_branch__Inline_0__"  # the graph's sr == 16000 branch


def main(source: str, target: str) -> None:
    model = onnx.load(source)
    branch = next(a.g for n in model.graph.node if n.op_type == "If"
                  for a in n.attribute if a.name == "then_branch")
    weights = {n.output[0][len(PREFIX):]: numpy_helper.to_array(n.attribute[0].t)
               for n in branch.node if n.op_type == "Constant" and n.output[0].startswith(PREFIX)}
    blob = np.concatenate([weights[name].astype("<f4").ravel() for name in ORDER])
    assert blob.size == 309_633, blob.size
    blob.tofile(target)
    print(f"wrote {blob.size} floats to {target}")


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
