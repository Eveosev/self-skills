import base64
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock


SKILL_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SKILL_DIR / "scripts"))

import config_lib as cfg  # noqa: E402
import deep_paper  # noqa: E402


class MinerUConfigTests(unittest.TestCase):
    def test_defaults_to_standard_tier_and_auto_ocr(self):
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("MINERU_TIER", None)
            os.environ.pop("MINERU_OCR_MODE", None)
            settings = cfg.get_mineru_settings({})
        self.assertEqual(settings, {"tier": "standard", "ocr_mode": "auto"})

    def test_precedence_cli_over_env_over_config(self):
        config = {"mineru": {"tier": "basic", "ocr_mode": "txt"}}
        with mock.patch.dict(
            os.environ, {"MINERU_TIER": "advanced", "MINERU_OCR_MODE": "ocr"}
        ):
            self.assertEqual(
                cfg.get_mineru_settings(config),
                {"tier": "advanced", "ocr_mode": "ocr"},
            )
            self.assertEqual(
                cfg.get_mineru_settings(config, tier_override="flash", ocr_mode_override="auto"),
                {"tier": "flash", "ocr_mode": "auto"},
            )

    def test_rejects_invalid_tier_or_ocr_mode(self):
        with self.assertRaises(cfg.ConfigError):
            cfg.get_mineru_settings({}, tier_override="ultra")
        with self.assertRaises(cfg.ConfigError):
            cfg.get_mineru_settings({}, ocr_mode_override="invalid")

    def test_find_mineru_binary_prefers_env_then_config_then_local_venv(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            env_bin = root / "env-mineru-kit"
            cfg_bin = root / "cfg-mineru-kit"
            venv_bin = root / ".venv" / "bin" / "mineru-kit"
            venv_bin.parent.mkdir(parents=True)
            for p in (env_bin, cfg_bin, venv_bin):
                p.write_text("#!/bin/sh\n", encoding="utf-8")

            with mock.patch.object(cfg, "SKILL_DIR", root), mock.patch.object(
                cfg, "get_vault_path", return_value=root
            ):
                with mock.patch.dict(os.environ, {"MINERU_BIN": str(env_bin)}):
                    self.assertEqual(
                        cfg.find_mineru_binary({"mineru_bin": str(cfg_bin)}),
                        str(env_bin),
                    )
                with mock.patch.dict(os.environ, {}, clear=False):
                    os.environ.pop("MINERU_BIN", None)
                    self.assertEqual(
                        cfg.find_mineru_binary({"mineru_bin": str(cfg_bin)}),
                        str(cfg_bin),
                    )
                    self.assertEqual(cfg.find_mineru_binary({}), str(venv_bin))


class MinerUExecutionTests(unittest.TestCase):
    def test_build_mineru_commands_for_mineru_kit_uses_tier_and_ocr_mode(self):
        cmds = deep_paper.build_mineru_commands(
            "/opt/venv/bin/mineru-kit",
            Path("/tmp/paper.pdf"),
            Path("/tmp/extracted"),
            tier="standard",
            ocr_mode="auto",
        )
        self.assertEqual(
            cmds[0],
            [
                "/opt/venv/bin/mineru-kit",
                "parse",
                "/tmp/paper.pdf",
                "--output",
                "/tmp/extracted/paper/auto",
                "--format",
                "markdown",
                "--tier",
                "standard",
                "--ocr-mode",
                "auto",
            ],
        )

    def test_build_mineru_commands_for_mineru_cli_passes_pages_all(self):
        cmds = deep_paper.build_mineru_commands(
            "/opt/venv/bin/mineru",
            Path("/tmp/paper.pdf"),
            Path("/tmp/extracted"),
            tier="basic",
            ocr_mode="txt",
        )
        self.assertEqual(
            cmds[0],
            [
                "/opt/venv/bin/mineru",
                "parse",
                "/tmp/paper.pdf",
                "--output",
                "/tmp/extracted/paper/txt/paper.md",
                "--format",
                "markdown",
                "--tier",
                "basic",
                "--pages",
                "all",
            ],
        )

    def test_extract_inline_base64_images_writes_files_and_rewrites_markdown(self):
        png_bytes = b"\x89PNG\r\n\x1a\nfake-png-content"
        b64 = base64.b64encode(png_bytes).decode("ascii")
        with tempfile.TemporaryDirectory() as tmp:
            md_path = Path(tmp) / "paper.md"
            md_path.write_text(
                f"# Title\n\n![](data:image/png;base64,{b64})\n\n"
                f"![Fig 2](data:image/jpeg;base64,{b64})\n",
                encoding="utf-8",
            )

            count = deep_paper.extract_inline_base64_images(md_path)
            self.assertEqual(count, 2)

            rewritten = md_path.read_text(encoding="utf-8")
            self.assertIn("![](images/figure-001.png)", rewritten)
            self.assertIn("![Fig 2](images/figure-002.jpg)", rewritten)
            self.assertNotIn("data:image/", rewritten)

            images = deep_paper.collect_mineru_images(md_path)
            self.assertEqual([p.name for p in images], ["figure-001.png", "figure-002.jpg"])
            self.assertEqual(images[0].read_bytes(), png_bytes)

    @mock.patch("deep_paper.subprocess.run")
    def test_run_mineru_extracts_inline_images_after_parse(self, mock_run):
        png_bytes = b"\x89PNG\r\n\x1a\nhello"
        b64 = base64.b64encode(png_bytes).decode("ascii")
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            pdf_path = root / "sample.pdf"
            pdf_path.write_bytes(b"%PDF-1.4\n")
            extracted_root = root / "extracted"

            def fake_run(cmd, capture_output=True, text=True, env=None):
                out_dir = Path(cmd[cmd.index("--output") + 1])
                out_dir.mkdir(parents=True, exist_ok=True)
                (out_dir / "sample.md").write_text(
                    f"# Sample\n\n![](data:image/png;base64,{b64})\n",
                    encoding="utf-8",
                )
                return subprocess.CompletedProcess(args=cmd, returncode=0, stdout="", stderr="")

            mock_run.side_effect = fake_run
            md_path = deep_paper.run_mineru(
                "/opt/venv/bin/mineru-kit",
                pdf_path,
                extracted_root,
                tier="standard",
                ocr_mode="auto",
            )

            self.assertIsNotNone(md_path)
            self.assertTrue(md_path.exists())
            images = deep_paper.collect_mineru_images(md_path)
            self.assertEqual([p.name for p in images], ["figure-001.png"])


if __name__ == "__main__":
    unittest.main()
