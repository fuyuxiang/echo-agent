"""Exercise plugin discovery and activation in an isolated Runtime installation."""

from __future__ import annotations

import argparse
import asyncio
from importlib.util import find_spec
from pathlib import Path
import shutil
from tempfile import TemporaryDirectory
from unittest.mock import patch

from echo_agent.agent.tools.registry import ToolRegistry
from echo_agent.bus.queue import MessageBus
from echo_agent.config.loader import load_config
from echo_agent.config.schema import Config
from echo_agent.plugins.manager import PluginManager


async def validate_directory_plugin(config: Config, workspace: Path, probe_source: Path, *, dependency_installed: bool) -> None:
    name = "directory-settings-probe"
    plugin = workspace / "plugins" / name
    plugin.mkdir()
    (plugin / "plugin.yaml").write_text(f"name: {name}\nversion: 1.0.0\n", encoding="utf-8")
    shutil.copy2(probe_source, plugin / "__init__.py")
    config.plugins.required = [name]
    config.plugins.allow = [name]
    config.plugins.config[name] = {"expected": "declared-dependency"}
    manager = PluginManager(config=config, workspace=workspace, bus=MessageBus(), tool_registry=ToolRegistry())
    try:
        try:
            await manager.discover_and_load()
        except RuntimeError as exc:
            if dependency_installed or str(exc) != f"required plugin unavailable: {name}":
                raise
            record, = manager.plugins
            assert record.status == "failed" and "pydantic_settings" in record.error
        else:
            assert dependency_installed, "The required directory plugin loaded without its dependency"
            record, = manager.plugins
            assert record.status == "activated" and record.source == "project"
    finally:
        await manager.shutdown()


async def validate(with_settings_plugin: bool) -> None:
    expected_module = find_spec("pydantic_settings")
    if with_settings_plugin:
        assert expected_module is not None, "The plugin's dependency was not installed"
    else:
        assert expected_module is None, "A base Runtime install pulled in pydantic-settings"

    fixtures = Path(__file__).resolve().parents[1] / "tests" / "fixtures"
    fixture = fixtures / "plugins" / "test-plugin"
    with TemporaryDirectory(prefix="echo-installed-plugins-") as directory:
        workspace = Path(directory)
        shutil.copytree(fixture, workspace / "plugins" / "test-plugin")
        config_path = workspace / "config.yaml"
        config_path.write_text("gateway:\n  port: 58124\n", encoding="utf-8")
        with patch.dict("os.environ", {
            "ECHO_AGENT_GATEWAY__PORT": "58125",
            "ECHO_INSTALLED_SETTINGS_PROBE": "declared-dependency",
        }):
            config = load_config(config_path)
            assert config.gateway.port == 58125, "Runtime lost its environment override"
            config.plugins.required = ["test-plugin"]
            config.plugins.allow = ["test-plugin"]
            if with_settings_plugin:
                config.plugins.required.append("settings-probe")
                config.plugins.allow.append("settings-probe")
                config.plugins.config["settings-probe"] = {"expected": "declared-dependency"}

            tools = ToolRegistry()
            manager = PluginManager(config=config, workspace=workspace, bus=MessageBus(), tool_registry=tools)
            try:
                await manager.discover_and_load()
                sources = {record.manifest.name: record.source for record in manager.plugins if record.status == "activated"}
                assert sources["test-plugin"] == "project"
                assert tools.has("test_echo")
                if with_settings_plugin:
                    assert sources["settings-probe"] == "entrypoint"
            finally:
                await manager.shutdown()
            await validate_directory_plugin(
                config, workspace, fixtures / "plugin-packages" / "settings-plugin" / "echo_settings_probe.py",
                dependency_installed=with_settings_plugin,
            )
    print("Validated installed Runtime configuration and plugin activation.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--with-settings-plugin", action="store_true")
    asyncio.run(validate(parser.parse_args().with_settings_plugin))
