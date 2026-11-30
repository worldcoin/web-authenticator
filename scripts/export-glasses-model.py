# /// script
# requires-python = ">=3.12,<3.13"
# dependencies = ["onnx==1.20.1", "torch==2.10.0"]
# ///
"""Regenerate the browser asset with uv run scripts/export-glasses-model.py."""

import hashlib
import io
from pathlib import Path
from urllib.request import urlopen

import onnx
from onnx.reference import ReferenceEvaluator
import torch
from torch import nn

SOURCE = (
    "https://github.com/mantasu/glasses-detector/releases/download/v1.0.0/"
    "classification_anyglasses_tinyclsnet_v1.pth"
)
SOURCE_BYTES = 125_140
SOURCE_SHA256 = "fbf1a12bbd70e485a96433642ca3588f4d0bea7ca4718163be7505a321138a86"
INPUT_SHAPE = (1, 256, 256, 4)


class TinyBinaryClassifier(nn.Module):
    """Glasses Detector v1.0.0 architecture (Mantas Birškus, MIT)."""

    def __init__(self):
        super().__init__()
        channels = (3, 5, 10, 15, 20, 25, 80)
        blocks = [
            nn.Sequential(
                nn.Conv2d(inputs, outputs, 3, bias=False),
                nn.ReLU(),
                nn.BatchNorm2d(outputs),
                nn.MaxPool2d(2, 2),
            )
            for inputs, outputs in zip(channels[:-1], channels[1:], strict=True)
        ]
        self.features = nn.Sequential(*blocks, nn.AdaptiveAvgPool2d(1), nn.Flatten())
        self.fc = nn.Linear(80, 1)

    def forward(self, image):
        return self.fc(self.features(image))


class BrowserClassifier(nn.Module):
    """Apply the upstream normalization to 256 × 256 canvas pixels."""

    def __init__(self, classifier):
        super().__init__()
        self.classifier = classifier
        self.register_buffer("mean", torch.tensor([0.485, 0.456, 0.406]).reshape(1, 3, 1, 1))
        self.register_buffer("std", torch.tensor([0.229, 0.224, 0.225]).reshape(1, 3, 1, 1))

    def forward(self, rgba):
        rgb = rgba[..., :3].permute(0, 3, 1, 2).float() / 255
        return self.classifier((rgb - self.mean) / self.std).sigmoid()


def main():
    with urlopen(SOURCE, timeout=15) as response:
        weights = response.read(SOURCE_BYTES + 1)
    if len(weights) != SOURCE_BYTES or hashlib.sha256(weights).hexdigest() != SOURCE_SHA256:
        raise ValueError("Unexpected Glasses Detector checkpoint.")

    torch.set_num_threads(1)
    classifier = TinyBinaryClassifier()
    classifier.load_state_dict(torch.load(io.BytesIO(weights), map_location="cpu", weights_only=True))
    model = BrowserClassifier(classifier).eval()
    example = torch.zeros(INPUT_SHAPE, dtype=torch.uint8)
    exported = io.BytesIO()
    torch.onnx.export(
        model, example, exported, dynamo=False, opset_version=17,
        input_names=["rgba"], output_names=["glasses_probability"],
    )
    graph = onnx.load_model_from_string(exported.getvalue())
    onnx.helper.set_model_props(graph, {
        "license": "MIT",
        "source_checkpoint": SOURCE,
        "source_sha256": SOURCE_SHA256,
    })
    onnx.checker.check_model(graph)
    reference = ReferenceEvaluator(graph)
    generator = torch.Generator().manual_seed(42)
    test_inputs = [example, torch.randint(256, INPUT_SHAPE, dtype=torch.uint8, generator=generator)]
    with torch.inference_mode():
        for pixels in test_inputs:
            expected = model(pixels)
            actual = torch.from_numpy(reference.run(None, {"rgba": pixels.numpy()})[0])
            torch.testing.assert_close(actual, expected, rtol=1e-5, atol=1e-6)

    data = graph.SerializeToString()
    digest = hashlib.sha256(data).hexdigest()
    output = Path(__file__).resolve().parents[1] / "web/public/models" / f"glasses-anyglasses-{digest[:12]}.onnx"
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_bytes(data)
    print(f"{output.name} · {len(data)} bytes · SHA-256 {digest}")
    print(f"ONNX matches PyTorch on {len(test_inputs)} input fixtures.")


if __name__ == "__main__":
    main()
