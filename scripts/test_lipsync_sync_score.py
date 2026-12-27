import importlib.util
import pathlib
import random
import unittest

MODULE_PATH = pathlib.Path(__file__).with_name("lipsync_sync_score.py")
SPEC = importlib.util.spec_from_file_location("lipsync_sync_score", MODULE_PATH)
score = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(score)


class LipSyncSyncScoreTests(unittest.TestCase):
    def test_aligned_signals_report_near_zero_offset(self):
        rng = random.Random(31)
        audio = [rng.random() for _ in range(48)]
        result = score.score_sync_signals(audio, audio)
        self.assertTrue(result["ok"])
        self.assertEqual(result["offsetMs"], 0)
        self.assertGreater(result["confidence"], 0.99)

    def test_half_second_video_lag_is_detected(self):
        rng = random.Random(94)
        audio = [rng.random() for _ in range(48)]
        visual = [0.0] * 5 + audio[:-5]
        result = score.score_sync_signals(audio, visual)
        self.assertTrue(result["ok"])
        self.assertEqual(result["offsetMs"], 500)
        self.assertGreater(result["confidence"], 0.99)

    def test_constant_signal_does_not_claim_sync(self):
        result = score.score_sync_signals([0.5] * 30, [0.5] * 30)
        self.assertFalse(result["ok"])


if __name__ == "__main__":
    unittest.main()
