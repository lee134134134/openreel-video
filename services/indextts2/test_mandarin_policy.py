import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from pydantic import ValidationError

import serve


class MandarinPolicyTests(unittest.TestCase):
    def test_request_model_accepts_only_mandarin_index_policy_values(self):
        body = serve.TtsBody(text="测试", lang="ZH", engine="index")
        self.assertEqual(body.lang, "ZH")
        self.assertEqual(body.engine, "index")
        with self.assertRaises(ValidationError):
            serve.TtsBody(text="测试", lang="EN", engine="index")
        with self.assertRaises(ValidationError):
            serve.TtsBody(text="测试", lang="ZH", engine="auto")

    def test_route_rejects_partial_strict_policy(self):
        response = serve.tts(serve.TtsBody(text="测试", lang="ZH"))
        self.assertEqual(response.status_code, 422)

    def test_strict_dispatch_uses_index_and_passes_mandarin_even_if_env_says_say(self):
        with patch.dict(os.environ, {"INDEXTTS2_ENGINE": "say"}):
            with patch.object(serve, "synthesize_index", return_value="indextts-2.5") as synthesize_index:
                result = serve._synthesize_engine(
                    "测试",
                    "/tmp/out.wav",
                    1.0,
                    None,
                    "warm",
                    None,
                    None,
                    None,
                    "ZH",
                    "index",
                )
        self.assertEqual(result, "indextts-2.5")
        synthesize_index.assert_called_once_with(
            "测试", "/tmp/out.wav", 1.0, "warm", None, None, None, "ZH"
        )

    def test_request_language_reaches_model_infer_instead_of_environment(self):
        captured = {}

        class FakeModel:
            def normalize_emo_vec(self, vector, apply_bias=True):
                return vector

            def infer(self, **kwargs):
                captured.update(kwargs)
                Path(kwargs["output_path"]).write_bytes(b"wav")

        with tempfile.TemporaryDirectory() as directory:
            output = str(Path(directory) / "out.wav")
            with patch.dict(os.environ, {"INDEXTTS2_LANG": "EN"}):
                with patch.object(serve, "index_model", return_value=FakeModel()):
                    with patch.object(serve, "resolve_reference", return_value="reference.wav"):
                        with patch.object(serve, "_checked_refs", set()):
                            with patch.object(serve, "inspect_reference_audio", return_value=[]):
                                with patch.object(serve, "validate_text_integrity", return_value=[]):
                                    with patch.object(serve, "naturalize_text", return_value="测试普通话。"):
                                        with patch.object(
                                            serve, "_ensure_terminal_punctuation", return_value="测试普通话。"
                                        ):
                                            with patch.object(serve, "env_number", return_value=None):
                                                with patch.object(serve, "master_wav"):
                                                    with patch.object(serve, "_index_kind", "2.5"):
                                                        serve.synthesize_index(
                                                            "测试普通话。",
                                                            output,
                                                            1.0,
                                                            "warm",
                                                            None,
                                                            "reference.wav",
                                                            lang="ZH",
                                                        )
        self.assertEqual(captured["lang"], "ZH")

    def test_legacy_call_without_policy_keeps_environment_dispatch(self):
        with patch.dict(os.environ, {"INDEXTTS2_ENGINE": "say"}):
            with patch.object(serve, "synthesize_say", return_value="macos-say") as synthesize_say:
                result = serve._synthesize_engine(
                    "测试",
                    "/tmp/out.wav",
                    1.0,
                    None,
                    "warm",
                )
        self.assertEqual(result, "macos-say")
        synthesize_say.assert_called_once()


if __name__ == "__main__":
    unittest.main()
