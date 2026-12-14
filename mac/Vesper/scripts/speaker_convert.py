import numpy as np, onnx, onnxruntime as ort, torch, coremltools as ct
from coremltools.converters.mil import Builder as mb, register_torch_op
from coremltools.converters.mil.frontend.torch.ops import _get_inputs

@register_torch_op
def prod(context, node):
    inputs = _get_inputs(context, node)
    x = inputs[0]
    if len(inputs) >= 2 and inputs[1] is not None and inputs[1].val is not None:
        axes = [int(inputs[1].val)]
        keep = bool(inputs[2].val) if len(inputs) > 2 and inputs[2] is not None and inputs[2].val is not None else False
        res = mb.reduce_prod(x=x, axes=axes, keep_dims=keep, name=node.name)
    else:
        res = mb.reduce_prod(x=x, name=node.name)
    context.add(res)
from onnx2torch import convert
m = onnx.load("resnet34.onnx")
print("inputs", [(i.name, [d.dim_value or d.dim_param for d in i.type.tensor_type.shape.dim]) for i in m.graph.input])
print("outputs", [(o.name, [d.dim_value or d.dim_param for d in o.type.tensor_type.shape.dim]) for o in m.graph.output])
net = convert(m).eval()
x = np.random.randn(1, 300, 80).astype(np.float32) * 3
ref = ort.InferenceSession("resnet34.onnx").run(None, {m.graph.input[0].name: x})[0]
with torch.no_grad():
    out = net(torch.from_numpy(x))
out = out[0] if isinstance(out, (list, tuple)) else out
print("torch vs onnx max diff", float(np.abs(out.numpy() - ref).max()), ref.shape)
traced = torch.jit.trace(net, torch.from_numpy(x))
ml = ct.convert(traced, inputs=[ct.TensorType(name="feats", shape=(1, ct.RangeDim(lower_bound=50, upper_bound=3000, default=300), 80))],
                outputs=[ct.TensorType(name="embedding")], minimum_deployment_target=ct.target.macOS15,
                compute_precision=ct.precision.FLOAT32)
ml.save("SpeakerEmbedding.mlpackage")
for T in (300, 120, 700):
    x = np.random.randn(1, T, 80).astype(np.float32) * 3
    ref = ort.InferenceSession("resnet34.onnx").run(None, {m.graph.input[0].name: x})[0]
    got = ml.predict({"feats": x})["embedding"]
    cos = float((ref*got).sum()/np.linalg.norm(ref)/np.linalg.norm(got))
    print("T", T, "coreml vs onnx cos", cos)
